const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';

const TABLES = {
  projects: [
    'id',
    'name',
    'status',
    'created_at',
    'eta',
    'team_size',
    'sync_requested_at',
    'allowed_emails'
  ],
  project_goals: [
    'id',
    'project_id',
    'type_key',
    'target_amount',
    'current_amount',
    'created_at'
  ],
  settings: [
    'id',
    'esporadico',
    'fixo',
    'updated_at'
  ]
};

const NUMERIC_FIELDS = new Set(['target_amount', 'current_amount', 'team_size']);

function columnName(index) {
  let name = '';
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) {
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  }
  return name;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getChromeAccessToken(interactive = false) {
  return new Promise((resolve, reject) => {
    if (!globalThis.chrome?.identity?.getAuthToken) {
      reject(new Error('A autenticação Google está disponível somente na extensão.'));
      return;
    }

    chrome.identity.getAuthToken({ interactive }, token => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      if (!token) {
        reject(new Error('Não foi possível obter autorização para acessar a planilha.'));
        return;
      }
      resolve(token);
    });
  });
}

export function createSheetsClient({
  spreadsheetId,
  getAccessToken,
  fetchImpl = globalThis.fetch,
  pollInterval = 30000
}) {
  if (!spreadsheetId || typeof getAccessToken !== 'function' || typeof fetchImpl !== 'function') {
    throw new Error('Configuração incompleta para acessar o Google Sheets.');
  }

  const watchers = new Set();
  const snapshots = new Map();
  let pollTimer = null;
  let pollInProgress = false;

  async function request(path, init = {}) {
    const token = await getAccessToken();
    const response = await fetchImpl(`${SHEETS_API}/${encodeURIComponent(spreadsheetId)}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers
      }
    });

    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 && globalThis.chrome?.identity?.removeCachedAuthToken) {
        await new Promise(resolve => {
          chrome.identity.removeCachedAuthToken({ token }, resolve);
        });
      }
      const message = result.error?.message || `Google Sheets retornou HTTP ${response.status}.`;
      const error = new Error(message);
      error.code = result.error?.status || String(response.status);
      throw error;
    }
    return result;
  }

  function parseTable(table, grid) {
    const headers = TABLES[table];
    if (!headers) throw new Error(`Tabela desconhecida: ${table}`);
    if (!grid.length) throw new Error(`A aba "${table}" está vazia; cabeçalhos não encontrados.`);
    const actualHeaders = grid[0].map(value => String(value || '').trim());
    const missingHeaders = headers.filter(header => !actualHeaders.includes(header));
    if (missingHeaders.length) {
      throw new Error(`Aba "${table}" sem as colunas obrigatórias: ${missingHeaders.join(', ')}.`);
    }

    const rows = grid.slice(1).map((cells, rowIndex) => {
      const row = {};
      actualHeaders.forEach((header, index) => {
        if (header) row[header] = cells[index] ?? null;
      });
      return { row, rowNumber: rowIndex + 2 };
    }).filter(({ row }) => row.id !== null && row.id !== undefined && String(row.id).trim() !== '');

    return { headers: actualHeaders, rows };
  }

  async function readTable(table) {
    if (!TABLES[table]) throw new Error(`Tabela desconhecida: ${table}`);
    const range = encodeURIComponent(`'${table}'!A:Z`);
    const result = await request(`/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
    return parseTable(table, result.values || []);
  }

  async function readTables(tables) {
    const parameters = new URLSearchParams();
    for (const table of tables) {
      if (!TABLES[table]) throw new Error(`Tabela desconhecida: ${table}`);
      parameters.append('ranges', `'${table}'!A:${columnName(TABLES[table].length - 1)}`);
    }
    parameters.set('valueRenderOption', 'UNFORMATTED_VALUE');
    const result = await request(`/values:batchGet?${parameters.toString()}`);
    const valueRanges = result.valueRanges || [];
    return new Map(tables.map((table, index) => [
      table,
      parseTable(table, valueRanges[index]?.values || [])
    ]));
  }

  function toValues(row, headers) {
    return headers.map(header => row[header] ?? '');
  }

  function makeRange(table, rowNumber, headers) {
    return `'${table}'!A${rowNumber}:${columnName(headers.length - 1)}${rowNumber}`;
  }

  async function appendRows(table, rows, headers) {
    if (!rows.length) return;
    const range = encodeURIComponent(`'${table}'!A:Z`);
    await request(`/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
      method: 'POST',
      body: JSON.stringify({
        majorDimension: 'ROWS',
        values: rows.map(row => toValues(row, headers))
      })
    });
  }

  async function updateRows(table, updates) {
    if (!updates.length) return;
    await request('/values:batchUpdate', {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: updates.map(({ rowNumber, row, headers }) => ({
          range: makeRange(table, rowNumber, headers),
          majorDimension: 'ROWS',
          values: [toValues(row, headers)]
        }))
      })
    });
  }

  function withDefaults(table, input) {
    const now = new Date().toISOString();
    const row = { ...input };
    if (!row.id) row.id = globalThis.crypto?.randomUUID?.();
    if (!row.id) throw new Error('Este navegador não oferece geração segura de IDs.');
    if (!row.created_at) row.created_at = now;

    if (table === 'projects') {
      row.status ??= 'active';
      row.team_size ??= 1;
      row.eta ??= '';
      row.sync_requested_at ??= '';
      row.allowed_emails ??= '';
    } else if (table === 'project_goals') {
      row.target_amount ??= 0;
      row.current_amount ??= 0;
    }

    for (const field of NUMERIC_FIELDS) {
      if (row[field] !== undefined && row[field] !== null && row[field] !== '') {
        row[field] = Number(row[field]);
        if (!Number.isFinite(row[field])) throw new Error(`Valor inválido para ${field}.`);
      }
    }
    return row;
  }

  function valuesEqual(left, right) {
    return String(left ?? '') === String(right ?? '');
  }

  function matchesFilters(row, filters) {
    return filters.every(({ type, field, value }) => {
      if (type === 'in') return value.some(item => valuesEqual(row[field], item));
      if (type === 'neq') return !valuesEqual(row[field], value);
      if (type === 'ilike') {
        const pattern = String(value).split('%').map(escapeRegex).join('.*');
        return new RegExp(pattern, 'i').test(String(row[field] ?? ''));
      }
      return valuesEqual(row[field], value);
    });
  }

  function projectColumns(row, columns) {
    if (columns === '*' || !columns) return { ...row };
    return Object.fromEntries(columns.split(',').map(value => value.trim()).filter(Boolean)
      .map(column => [column, row[column] ?? null]));
  }

  function normalizeError(error) {
    return { message: error.message || String(error), code: error.code || 'SHEETS_ERROR' };
  }

  async function execute(query) {
    try {
      const { headers, rows } = await readTable(query.table);
      const matching = rows.filter(({ row }) => matchesFilters(row, query.filters));

      if (query.action === 'select') {
        let selected = matching.map(({ row }) => row);
        if (query.orderBy) {
          const { field, ascending } = query.orderBy;
          selected = [...selected].sort((a, b) => {
            const left = a[field];
            const right = b[field];
            if (left === right) return 0;
            if (left === null || left === undefined || left === '') return ascending ? -1 : 1;
            if (right === null || right === undefined || right === '') return ascending ? 1 : -1;
            const comparison = left < right ? -1 : 1;
            return ascending ? comparison : -comparison;
          });
        }

        const count = selected.length;
        if (query.limitCount !== null) selected = selected.slice(0, query.limitCount);
        const data = query.head ? null : selected.map(row => projectColumns(row, query.columns));
        return finalize({ data, error: null, count: query.countExact ? count : null }, query.singleMode);
      }

      if (query.action === 'insert') {
        const inserted = query.input.map(item => withDefaults(query.table, item));
        await appendRows(query.table, inserted, headers);
        return finalize({
          data: query.returning ? inserted.map(row => projectColumns(row, query.columns)) : null,
          error: null,
          count: null
        }, query.singleMode);
      }

      if (query.action === 'update') {
        const updates = matching.map(({ row, rowNumber }) => {
          const updated = { ...row, ...query.input };
          for (const field of NUMERIC_FIELDS) {
            if (updated[field] !== undefined && updated[field] !== null && updated[field] !== '') {
              updated[field] = Number(updated[field]);
              if (!Number.isFinite(updated[field])) throw new Error(`Valor inválido para ${field}.`);
            }
          }
          return { rowNumber, row: updated, headers };
        });
        await updateRows(query.table, updates);
        const data = updates.map(({ row }) => row);
        return finalize({ data: query.returning ? data : null, error: null, count: null }, query.singleMode);
      }

      if (query.action === 'upsert') {
        const written = [];
        const updates = [];
        const inserts = [];
        for (const item of query.input) {
          const input = withDefaults(query.table, item);
          const conflict = rows.find(({ row }) => {
            if (item.id && valuesEqual(row.id, item.id)) return true;
            return query.table === 'project_goals'
              && valuesEqual(row.project_id, item.project_id)
              && valuesEqual(row.type_key, item.type_key);
          });
          if (conflict) {
            const updated = { ...conflict.row, ...input };
            if (!item.created_at) updated.created_at = conflict.row.created_at;
            updates.push({ rowNumber: conflict.rowNumber, row: updated, headers });
            written.push(updated);
          } else {
            inserts.push(input);
            written.push(input);
          }
        }
        await updateRows(query.table, updates);
        await appendRows(query.table, inserts, headers);
        return finalize({
          data: query.returning ? written.map(row => projectColumns(row, query.columns)) : null,
          error: null,
          count: null
        }, query.singleMode);
      }

      if (query.action === 'delete') {
        if (matching.length) {
          await request('/values:batchClear', {
            method: 'POST',
            body: JSON.stringify({ ranges: matching.map(({ rowNumber }) => (
              `'${query.table}'!A${rowNumber}:${columnName(headers.length - 1)}${rowNumber}`
            )) })
          });
        }
        return { data: null, error: null, count: null };
      }

      throw new Error(`Operação não suportada: ${query.action}`);
    } catch (error) {
      return { data: null, error: normalizeError(error), count: null };
    }
  }

  function finalize(result, singleMode) {
    if (!singleMode || result.error) return result;
    if (singleMode === 'maybeSingle' && result.data.length === 0) return { ...result, data: null };
    if (result.data.length === 1) return { ...result, data: result.data[0] };
    return {
      ...result,
      data: null,
      error: {
        message: `Esperava exatamente um registro, mas encontrei ${result.data.length}.`,
        code: 'PGRST116'
      }
    };
  }

  class Query {
    constructor(table) {
      if (!TABLES[table]) throw new Error(`Tabela desconhecida: ${table}`);
      this.table = table;
      this.action = 'select';
      this.columns = '*';
      this.filters = [];
      this.orderBy = null;
      this.limitCount = null;
      this.singleMode = null;
      this.countExact = false;
      this.head = false;
      this.input = [];
      this.returning = false;
    }

    select(columns = '*', options = {}) {
      this.columns = columns || '*';
      this.returning = true;
      this.countExact = options.count === 'exact';
      this.head = options.head === true;
      return this;
    }

    eq(field, value) {
      this.filters.push({ type: 'eq', field, value });
      return this;
    }

    neq(field, value) {
      this.filters.push({ type: 'neq', field, value });
      return this;
    }

    in(field, values) {
      this.filters.push({ type: 'in', field, value: values });
      return this;
    }

    ilike(field, value) {
      this.filters.push({ type: 'ilike', field, value });
      return this;
    }

    order(field, options = {}) {
      this.orderBy = { field, ascending: options.ascending !== false };
      return this;
    }

    limit(count) {
      this.limitCount = Math.max(0, Number(count) || 0);
      return this;
    }

    insert(value) {
      this.action = 'insert';
      this.input = (Array.isArray(value) ? value : [value]).map(item => ({ ...item }));
      return this;
    }

    upsert(value) {
      this.action = 'upsert';
      this.input = (Array.isArray(value) ? value : [value]).map(item => ({ ...item }));
      return this;
    }

    update(value) {
      this.action = 'update';
      this.input = { ...value };
      return this;
    }

    delete() {
      this.action = 'delete';
      return this;
    }

    single() {
      this.singleMode = 'single';
      return this;
    }

    maybeSingle() {
      this.singleMode = 'maybeSingle';
      return this;
    }

    then(resolve, reject) {
      return execute(this).then(resolve, reject);
    }
  }

  async function poll() {
    if (pollInProgress || watchers.size === 0) return;
    pollInProgress = true;
    const tables = [...new Set([...watchers].map(watcher => watcher.table))];

    try {
      const tableData = await readTables(tables);
      for (const table of tables) {
        const { rows } = tableData.get(table);
        const current = new Map(rows.map(({ row }) => [String(row.id), row]));
        const previous = snapshots.get(table);

        if (previous) {
          for (const [id, row] of current) {
            const old = previous.get(id);
            if (!old || JSON.stringify(old) !== JSON.stringify(row)) {
              dispatch(table, old ? 'UPDATE' : 'INSERT', row, old || null);
            }
          }
          for (const [id, row] of previous) {
            if (!current.has(id)) dispatch(table, 'DELETE', null, row);
          }
        }
        snapshots.set(table, current);
        for (const watcher of watchers) {
          if (watcher.table === table && !watcher.subscribed) {
            watcher.subscribed = true;
            watcher.statusCallback?.('SUBSCRIBED');
          }
        }
      }
    } catch (error) {
      for (const watcher of watchers) {
        if (watcher.subscribed) watcher.statusCallback?.('CHANNEL_ERROR', error);
        watcher.subscribed = false;
      }
    } finally {
      pollInProgress = false;
    }
  }

  function dispatch(table, event, row, old) {
    for (const watcher of watchers) {
      if (watcher.table !== table) continue;
      for (const registration of watcher.registrations) {
        const requestedEvent = registration.filter.event;
        if (requestedEvent !== '*' && requestedEvent !== event) continue;
        registration.callback({ eventType: event, new: row, old });
      }
    }
  }

  return {
    from(table) {
      return new Query(table);
    },
    channel(name) {
      const registrations = [];
      let channelWatchers = [];
      return {
        on(_type, filter, callback) {
          registrations.push({ filter, callback });
          return this;
        },
        subscribe(statusCallback) {
          if (!registrations.length) throw new Error('O canal precisa registrar ao menos um listener.');
          const tables = new Set(registrations.map(registration => registration.filter.table));
          channelWatchers = [...tables].map(table => ({
            name,
            table,
            registrations: registrations.filter(registration => registration.filter.table === table),
            statusCallback,
            subscribed: false
          }));
          channelWatchers.forEach(watcher => watchers.add(watcher));
          if (!pollTimer) pollTimer = setInterval(poll, pollInterval);
          poll();
          return this;
        },
        unsubscribe() {
          channelWatchers.forEach(watcher => watchers.delete(watcher));
          if (watchers.size === 0 && pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
          return Promise.resolve('ok');
        }
      };
    }
  };
}
