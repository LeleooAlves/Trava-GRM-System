import { createSheetsClient } from './sheets-db.mjs';
import { connectGoogleSheets, getGoogleSheetsToken, hasGoogleSheetsToken, restoreGoogleSheetsSession } from './google-auth.js';

const sheetsDb = createSheetsClient({
    spreadsheetId: '12KvLRoilCk7xA6qZZF8isZS_Wp48bEjhYx8215gGLno',
    getAccessToken: getGoogleSheetsToken
});

// State
let currentProjectId = null;
let projectGoals = {}; // { '0-20': { target: 0, current: 0, id: ... } }
let currentProjectIsPaused = false;
let currentProjectPauseMeta = { total_paused_seconds: 0, paused_at: 0 };

// DOM Elements
const projectSelect = document.getElementById('projectSelect');
const createProjectBtn = document.getElementById('createProjectBtn');
const newProjectModal = document.getElementById('newProjectModal');
const closeModalSpan = document.getElementsByClassName('close')[0];
const confirmCreateProjectBtn = document.getElementById('confirmCreateProject');
const newProjectNameInput = document.getElementById('newProjectName');
const newProjectLinkInput = document.getElementById('newProjectLink');
const newProjectETAInput = document.getElementById('newProjectETA');
const newProjectWebhookSelect = document.getElementById('newProjectWebhook');
const saveGoalsBtn = document.getElementById('saveGoalsBtn');
const cardsContainer = document.getElementById('goalsCardsContainer');

// New Aggregate Stats Elements
const totalKeywordsDoneEl = document.getElementById('totalKeywordsDone');
const totalProjectsAddedEl_fixed = document.getElementById('totalProjectsAdded');
const totalProjectsFinishedEl = document.getElementById('totalProjectsFinished');

// Notification Elements
const toastEl = document.getElementById('toast');
const confirmModalEl = document.getElementById('confirmModal');
const confirmTitleEl = document.getElementById('confirmTitle');
const confirmMessageEl = document.getElementById('confirmMessage');
const confirmOkBtn = document.getElementById('confirmOk');
const confirmCancelBtn = document.getElementById('confirmCancel');

// Group Settings State
const SETTINGS_KEY = 'grm_group_settings';
let groupSettings = {
    esporadico: [],
    fixo: []
};

function loadGroupSettings() {
    try {
        const saved = localStorage.getItem(SETTINGS_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            groupSettings = {
                esporadico: parseGroupEmails(parsed.esporadico),
                fixo: parseGroupEmails(parsed.fixo)
            };
        }
    } catch (e) {
        console.error('Error loading group settings:', e);
    }
    updateSettingsUI();
}

function parseGroupEmails(value) {
    return String(value || '')
        .split(/[\n,;]+/)
        .map(email => email.trim().toLowerCase())
        .filter(Boolean);
}

function getGroupSettingsRow() {
    return {
        id: 'group_settings',
        esporadico: (groupSettings.esporadico || []).join('\n'),
        fixo: (groupSettings.fixo || []).join('\n'),
        updated_at: new Date().toISOString()
    };
}

function applyGroupSettingsRow(row) {
    groupSettings = {
        esporadico: parseGroupEmails(row.esporadico),
        fixo: parseGroupEmails(row.fixo)
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(groupSettings));
    updateSettingsUI();
}

async function syncGroupSettingsFromSheet() {
    const { data, error } = await sheetsDb
        .from('settings')
        .select('*')
        .eq('id', 'group_settings')
        .maybeSingle();

    if (error) {
        console.error('Falha ao carregar configurações da planilha:', error.message);
        showToast('Erro ao carregar configurações da planilha: ' + error.message);
        return;
    }

    if (data) {
        applyGroupSettingsRow(data);
        return;
    }

    if (!groupSettings.esporadico.length && !groupSettings.fixo.length) return;

    const { error: saveError } = await sheetsDb
        .from('settings')
        .upsert([getGroupSettingsRow()]);

    if (saveError) {
        console.error('Falha ao migrar configurações para a planilha:', saveError.message);
        showToast('Erro ao salvar configurações na planilha: ' + saveError.message);
    }
}

async function saveGroupSettings() {
    const esporadicoText = document.getElementById('settingsEsporadicoEmails').value;
    const fixoText = document.getElementById('settingsFixoEmails').value;

    const esporadicoEmails = parseGroupEmails(esporadicoText);
    const fixoEmails = parseGroupEmails(fixoText);

    groupSettings = {
        esporadico: esporadicoEmails,
        fixo: fixoEmails
    };

    localStorage.setItem(SETTINGS_KEY, JSON.stringify(groupSettings));
    updateSettingsUI();

    const { error } = await sheetsDb
        .from('settings')
        .upsert([getGroupSettingsRow()]);

    if (error) {
        console.error('Falha ao salvar configurações na planilha:', error.message);
        showToast('Erro ao salvar configurações na planilha: ' + error.message);
        return;
    }

    showToast('Configurações salvas na planilha!');
}

function updateSettingsUI() {
    const esporadicoTextarea = document.getElementById('settingsEsporadicoEmails');
    const fixoTextarea = document.getElementById('settingsFixoEmails');
    const esporadicoBadge = document.getElementById('esporadicoCountBadge');
    const fixoBadge = document.getElementById('fixoCountBadge');

    if (esporadicoTextarea && document.activeElement !== esporadicoTextarea) {
        esporadicoTextarea.value = (groupSettings.esporadico || []).join('\n');
    }
    if (fixoTextarea && document.activeElement !== fixoTextarea) {
        fixoTextarea.value = (groupSettings.fixo || []).join('\n');
    }

    if (esporadicoBadge) {
        esporadicoBadge.textContent = `${(groupSettings.esporadico || []).length} Agentes`;
    }
    if (fixoBadge) {
        fixoBadge.textContent = `${(groupSettings.fixo || []).length} Agentes`;
    }
}

function autoFillNewProjectEmails() {
    const webhookSelect = document.getElementById('newProjectWebhook');
    const emailsTextarea = document.getElementById('projectEmails');
    if (!webhookSelect || !emailsTextarea) return;

    const val = webhookSelect.value;
    if (val === 'none') {
        emailsTextarea.value = '';
    } else if (val.includes('1442949842820141281') || val === 'esporadico') {
        emailsTextarea.value = (groupSettings.esporadico || []).join('\n');
    } else if (val.includes('1442947625715368067') || val === 'fixo') {
        emailsTextarea.value = (groupSettings.fixo || []).join('\n');
    } else {
        emailsTextarea.value = '';
    }
}

// --- Initialization ---

let pollingInitialized = false;

function formatConnectionError(error) {
    const message = error?.message || String(error || '');
    if (error?.code === 'RESOURCE_EXHAUSTED' || /quota exceeded/i.test(message)) {
        return 'Limite de leituras atingido. Aguarde um minuto.';
    }
    if (/OAuth2|unauthorized|invalid credentials|HTTP 401|HTTP 403/i.test(message)) {
        return 'Conecte-se ao Google Sheets';
    }
    return message || 'Desconectado';
}

function updateConnectionStatus(isOnline, error = null) {
    const status = document.getElementById('connectionStatus');
    const text = document.getElementById('connectionText');
    const connectButton = document.getElementById('connectSheetsBtn');
    if (status) status.className = `status-indicator ${isOnline ? 'online' : 'offline'}`;
    if (text) text.textContent = isOnline ? 'Sincronizado' : formatConnectionError(error);
    if (connectButton) connectButton.hidden = isOnline;
}

async function init() {
    loadGroupSettings();
    updateProjectControlsVisibility(false);
    setupEventListeners();
    initNavSlider();
    setupExtensionListener();

    const connectButton = document.getElementById('connectSheetsBtn');
    connectButton.addEventListener('click', async () => {
        connectButton.disabled = true;
        connectButton.textContent = 'Conectando...';
        try {
            await connectGoogleSheets({ forcePrompt: true });
            await initializeDatabase();
        } catch (error) {
            console.error('Falha na autenticação Google:', error);
            updateConnectionStatus(false, error);
        } finally {
            connectButton.disabled = false;
            connectButton.textContent = 'Conectar Google Sheets';
        }
    });

    if (!hasGoogleSheetsToken()) {
        await restoreGoogleSheetsSession();
    }
    if (!hasGoogleSheetsToken()) {
        updateConnectionStatus(false, new Error('Conecte-se ao Google Sheets'));
        return;
    }
    await initializeDatabase();
}

async function initializeDatabase() {
    const { error } = await sheetsDb.from('projects').select('id').limit(1);
    if (error) {
        console.error('Falha ao conectar à planilha:', error.message);
        updateConnectionStatus(false, error);
        return;
    }

    updateConnectionStatus(true);
    await syncGroupSettingsFromSheet();
    await loadProjects();
    await updateAggregateStats();
    if (!pollingInitialized) {
        setupSheetsPolling();
        pollingInitialized = true;
    }
}

// Listen for messages from the extension background
function setupExtensionListener() {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((message) => {
            if (message.type === 'PROJECT_UPDATED') {
                console.log('Update signal received from background!');
                if (currentProjectId) loadProjectData(currentProjectId);
                updateAggregateStats();
            }
        });
    }
}

// --- Google Sheets Interaction ---

async function loadProjects() {
    const { data, error } = await sheetsDb
        .from('projects')
        .select('*')
        .eq('status', 'active')
        .order('created_at', { ascending: false });

    if (error) {
        console.error('Error loading projects:', error);
        return;
    }

    const currentVal = projectSelect.value;
    projectSelect.innerHTML = '<option value="">Selecione um projeto...</option>';

    data.forEach(project => {
        const option = document.createElement('option');
        option.value = project.id;
        option.textContent = project.name;
        projectSelect.appendChild(option);
    });

    if (currentVal) {
        projectSelect.value = currentVal;
    }
}

async function createProject(name) {
    if (!name.trim()) return;

    // Check for existing project
    const { data: existing } = await sheetsDb
        .from('projects')
        .select('id')
        .eq('name', name)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

    if (existing) {
        showToast('Projeto já existe!');
        return;
    }

    const typeSelect = document.getElementById('newProjectType');
    const isDiferenciado = typeSelect && typeSelect.value === 'diferenciado';

    const emailsInput = document.getElementById('projectEmails');
    const emails = emailsInput
        ? emailsInput.value.split(/[\n,;]+/).map(e => e.trim().toLowerCase()).filter(e => e).join(',')
        : '';

    const projectETA = newProjectETAInput ? newProjectETAInput.value : null;

    const insertData = { name: name, allowed_emails: emails };
    if (projectETA) insertData.eta = projectETA;

    const { data, error } = await sheetsDb
        .from('projects')
        .insert([insertData])
        .select()
        .single();

    if (error) {
        showToast('Erro ao criar projeto: ' + error.message);
    } else {
        const projectLink = newProjectLinkInput ? newProjectLinkInput.value.trim() : '';
        const etaText = projectETA ? projectETA.split('-').reverse().join('/') : 'Nenhum ETA fornecido';

        // Webhook do Discord
        const webhookUrl = newProjectWebhookSelect ? newProjectWebhookSelect.value : 'https://discord.com/api/webhooks/1442949842820141281/zqt-Lyone9fzgSj58GmKzMgrREf9O1gF_t5qHpOUeWmZvCHl72G7_oGcZSnjI_JvR3x5';
        
        const payload = {
            content: `@here\nprojeto novo:\n\nnome: ${name}\nlink: ${projectLink || 'Nenhum link fornecido'}\nETA: ${etaText}\n\nO projeto ja está configurado na extensão, não se esqueçam de selecionar o projeto correto na extensão e recarregar a página do sistema de SQE para que a extensão funcione corretamente.`
        };

        try {
            if (webhookUrl !== 'none') {
                fetch(webhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
            }
        } catch (e) {
            console.error('Erro ao enviar webhook:', e);
        }

        const initialTypes = isDiferenciado ? ['0-100%'] : ['0-20', '20-50', '50-80', '80-100'];
        const goalsToInsert = initialTypes.map(t => ({
            project_id: data.id,
            type_key: t.replace(/%/g, '').trim(),
            target_amount: 0,
            current_amount: 0
        }));
        await sheetsDb.from('project_goals').insert(goalsToInsert);

        newProjectModal.style.display = 'none';
        newProjectNameInput.value = '';
        if (newProjectLinkInput) newProjectLinkInput.value = '';
        if (newProjectETAInput) newProjectETAInput.value = '';
        if (typeSelect) typeSelect.value = 'normal';
        if (emailsInput) emailsInput.value = ''; // Reset emails
        await loadProjects();
        await updateAggregateStats();
        projectSelect.value = data.id;
        loadProjectData(data.id);
        showToast('Projeto criado com sucesso!');
    }
}

async function loadProjectData(projectId) {
    if (!projectId) {
        resetUI();
        return;
    }
    currentProjectId = projectId;

    // Load Goals
    const { data: goals, error: goalsError } = await sheetsDb
        .from('project_goals')
        .select('*')
        .eq('project_id', projectId);

    if (goalsError) {
        alert('Erro ao carregar metas: ' + goalsError.message);
        return;
    }

    // Load Project Details
    const { data: project, error: projError } = await sheetsDb
        .from('projects')
        .select('eta, team_size')
        .eq('id', projectId)
        .single();

    if (project) {
        const etaInput = document.getElementById('eta-input');
        if (etaInput) etaInput.value = project.eta || '';

        const peopleInput = document.getElementById('peopleInput');
        if (peopleInput) peopleInput.value = project.team_size || 1;
    }

    projectGoals = {};

    if (goals && goals.length > 0) {
        goals.forEach(g => {
            // Normalize key when loading from DB (Safety)
            const cleanKey = g.type_key.toString().replace(/%/g, '').trim();
            projectGoals[cleanKey] = g;
        });
    } else {
        const defaultTypes = ['0-20', '20-50', '50-80', '80-100'];
        // Ensure all default types exist in the object
        defaultTypes.forEach(type => {
            projectGoals[type] = { target_amount: 0, current_amount: 0, type_key: type };
        });
    }

    // Load Pause State
    const pauseMeta = projectGoals['__pause_meta__'];
    if (pauseMeta) {
        currentProjectPauseMeta = {
            total_paused_seconds: Number(pauseMeta.target_amount) || 0,
            paused_at: Number(pauseMeta.current_amount) || 0
        };
        currentProjectIsPaused = Number(pauseMeta.current_amount) > 0;
    } else {
        currentProjectPauseMeta = { total_paused_seconds: 0, paused_at: 0 };
        currentProjectIsPaused = false;
    }
    updatePauseUI(currentProjectIsPaused);
    updateProjectControlsVisibility(true);

    updateUI();
}

function updateProjectControlsVisibility(hasProject) {
    const wrapper = document.querySelector('.control-panel-wrapper');
    if (wrapper) {
        if (hasProject) {
            wrapper.classList.add('has-project');
        } else {
            wrapper.classList.remove('has-project');
        }
    }

    const controls = document.querySelectorAll('.project-only-control');
    controls.forEach(el => {
        if (hasProject) {
            el.classList.remove('is-hidden');
        } else {
            el.classList.add('is-hidden');
        }
    });
}

function updatePauseUI(isPaused) {
    const toggleBtn = document.getElementById('togglePauseBtn');
    const pauseIcon = document.getElementById('pauseIconSvg');
    const playIcon = document.getElementById('playIconSvg');

    if (!toggleBtn) return;

    if (isPaused) {
        toggleBtn.className = 'icon-btn-action pause status-toggle project-only-control paused';
        toggleBtn.title = 'Retomar Projeto (Pausado)';
        if (pauseIcon) pauseIcon.classList.add('is-hidden');
        if (playIcon) playIcon.classList.remove('is-hidden');
    } else {
        toggleBtn.className = 'icon-btn-action pause status-toggle project-only-control running';
        toggleBtn.title = 'Pausar Projeto (Em Andamento)';
        if (pauseIcon) pauseIcon.classList.remove('is-hidden');
        if (playIcon) playIcon.classList.add('is-hidden');
    }
}

async function toggleProjectPause() {
    if (!currentProjectId) {
        showToast('Selecione um projeto primeiro.');
        return;
    }

    const nowEpoch = Math.floor(Date.now() / 1000);
    const existingMetaGoal = projectGoals['__pause_meta__'];

    if (currentProjectIsPaused) {
        // Resume project
        const pausedAt = currentProjectPauseMeta.paused_at || nowEpoch;
        const elapsed = Math.max(0, nowEpoch - pausedAt);
        const newTotalPaused = currentProjectPauseMeta.total_paused_seconds + elapsed;

        const goalData = {
            project_id: currentProjectId,
            type_key: '__pause_meta__',
            target_amount: newTotalPaused,
            current_amount: 0
        };
        if (existingMetaGoal && existingMetaGoal.id) goalData.id = existingMetaGoal.id;

        const { error } = await sheetsDb.from('project_goals').upsert([goalData]);
        if (error) {
            showToast('Erro ao retomar projeto: ' + error.message);
        } else {
            showToast('Projeto retomado (EM ANDAMENTO)!');
            currentProjectIsPaused = false;
            currentProjectPauseMeta = { total_paused_seconds: newTotalPaused, paused_at: 0 };
            updatePauseUI(false);
            await updateAggregateStats();
        }
    } else {
        // Pause project
        const goalData = {
            project_id: currentProjectId,
            type_key: '__pause_meta__',
            target_amount: currentProjectPauseMeta.total_paused_seconds,
            current_amount: nowEpoch
        };
        if (existingMetaGoal && existingMetaGoal.id) goalData.id = existingMetaGoal.id;

        const { error } = await sheetsDb.from('project_goals').upsert([goalData]);
        if (error) {
            showToast('Erro ao pausar projeto: ' + error.message);
        } else {
            showToast('Projeto PAUSADO!');
            currentProjectIsPaused = true;
            currentProjectPauseMeta = { total_paused_seconds: currentProjectPauseMeta.total_paused_seconds, paused_at: nowEpoch };
            updatePauseUI(true);
            await updateAggregateStats();
        }
    }
}

async function updateETA(newDate) {
    if (!currentProjectId) return;

    const { error } = await sheetsDb
        .from('projects')
        .update({ eta: newDate })
        .eq('id', currentProjectId);

    if (error) {
        console.error('Error updating ETA:', error);
    }
}

async function finishProject() {
    if (!currentProjectId) {
        showToast('Selecione um projeto para finalizar.');
        return;
    }

    showConfirm(
        'Finalizar Projeto',
        'Tem certeza que deseja finalizar este projeto? Ele será movido para a aba "Finalizados".',
        async () => {
            // If project was paused when finishing, finalize total_paused_seconds
            if (currentProjectIsPaused) {
                const nowEpoch = Math.floor(Date.now() / 1000);
                const elapsed = Math.max(0, nowEpoch - (currentProjectPauseMeta.paused_at || nowEpoch));
                const newTotalPaused = currentProjectPauseMeta.total_paused_seconds + elapsed;
                const existingMetaGoal = projectGoals['__pause_meta__'];
                const goalData = {
                    project_id: currentProjectId,
                    type_key: '__pause_meta__',
                    target_amount: newTotalPaused,
                    current_amount: 0
                };
                if (existingMetaGoal && existingMetaGoal.id) goalData.id = existingMetaGoal.id;
                await sheetsDb.from('project_goals').upsert([goalData]);
            }

            const { error } = await sheetsDb
                .from('projects')
                .update({ status: 'completed', sync_requested_at: new Date().toISOString() })
                .eq('id', currentProjectId);

            if (error) {
                showToast('Erro ao finalizar projeto: ' + error.message);
            } else {
                showToast('Projeto finalizado!');
                await loadProjects();
                await updateAggregateStats();
                projectSelect.value = '';
                loadProjectData(null);
            }
        }
    );
}

async function saveGoals() {
    if (!currentProjectId) {
        showToast('Selecione um projeto primeiro.');
        return;
    }

    if (currentProjectIsPaused) {
        showToast('O projeto está PAUSADO. Retome para alterar e salvar as metas.');
        return;
    }

    const updates = [];
    const cards = cardsContainer.querySelectorAll('.keyword-card');

    cards.forEach(card => {
        const typeKeyRaw = card.getAttribute('data-type');
        const cleanType = typeKeyRaw.replace(/%/g, '').trim();
        const targetInput = card.querySelector('.goal-input');
        const doneInput = card.querySelector('.done-input');

        const targetAmount = parseInt(targetInput.value) || 0;
        const currentAmount = parseInt(doneInput.value) || 0;

        const existing = projectGoals[cleanType];
        if (existing && existing.id) {
            updates.push({
                id: existing.id,
                project_id: currentProjectId,
                type_key: cleanType,
                target_amount: targetAmount,
                current_amount: currentAmount
            });
        } else {
            updates.push({
                project_id: currentProjectId,
                type_key: cleanType,
                target_amount: targetAmount,
                current_amount: currentAmount
            });
        }
    });

    // Separate existing records (have id) from new ones
    const toUpdate = updates.filter(u => u.id);
    const toInsert = updates.filter(u => !u.id);

    let saveError = null;

    // Update each existing goal individually by primary key (avoids any upsert conflict)
    for (const record of toUpdate) {
        const { error } = await sheetsDb
            .from('project_goals')
            .update({
                target_amount: record.target_amount,
                current_amount: record.current_amount
            })
            .eq('id', record.id);
        if (error) { saveError = error; break; }
    }

    // Insert truly new goals
    if (!saveError && toInsert.length > 0) {
        const { error } = await sheetsDb
            .from('project_goals')
            .insert(toInsert);
        if (error) saveError = error;
    }

    if (saveError) {
        showToast('Erro ao salvar: ' + saveError.message);
    } else {
        showToast('Salvo com sucesso!');
        loadProjectData(currentProjectId);
        await updateAggregateStats();
    }
}

// --- Real-time Logic ---

function setupSheetsPolling() {
    const handleStatus = (status, error) => {
        if (status === 'SUBSCRIBED') updateConnectionStatus(true);
        if (status === 'CHANNEL_ERROR') updateConnectionStatus(false, error);
    };

    sheetsDb
        .channel('project_goals')
        .on('sheets_changes', { event: '*', table: 'project_goals' }, payload => {
            updateAggregateStats();
            if (currentProjectId && payload.new && payload.new.project_id === currentProjectId) {
                const goal = payload.new;
                const cleanKey = goal.type_key.toString().replace(/%/g, '').trim();
                projectGoals[cleanKey] = goal;
                updateUI();
            }
        })
        .subscribe(handleStatus);

    sheetsDb
        .channel('projects')
        .on('sheets_changes', { event: '*', table: 'projects' }, () => {
            // Refresh stats when projects are added or finished
            updateAggregateStats();
            // Maybe refresh list if on project selection screen?
            if (!currentProjectId) loadProjects();
        })
        .subscribe(handleStatus);

    sheetsDb
        .channel('settings')
        .on('sheets_changes', { event: '*', table: 'settings' }, payload => {
            if (payload.new?.id === 'group_settings') applyGroupSettingsRow(payload.new);
        })
        .subscribe(handleStatus);
}

// --- UI Logic ---

function resetUI() {
    currentProjectId = null;
    projectGoals = {};
    currentProjectIsPaused = false;
    currentProjectPauseMeta = { total_paused_seconds: 0, paused_at: 0 };
    updatePauseUI(false);
    updateProjectControlsVisibility(false);

    cardsContainer.innerHTML = '<div class="no-project-selected">Nenhum projeto selecionado.</div>';

    const dailyGoalLabel = document.getElementById('dailyGoal');
    if (dailyGoalLabel) dailyGoalLabel.textContent = '0';
}

function updateUI() {
    if (!currentProjectId) {
        resetUI();
        return;
    }

    cardsContainer.innerHTML = '';
    let totalPending = 0;

    // Filter out internal metadata keys starting with __ (e.g. __pause_meta__)
    const types = Object.keys(projectGoals)
        .filter(type => !type.startsWith('__'))
        .sort((a, b) => (parseInt(a.split('-')[0]) || 0) - (parseInt(b.split('-')[0]) || 0));

    const cardIcons = {
        '0-20': `<svg viewBox="0 0 24 24" fill="none" stroke="#FA541C" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/></svg>`,
        '20-50': `<svg viewBox="0 0 24 24" fill="none" stroke="#FA541C" stroke-width="2"><line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/></svg>`,
        '50-80': `<svg viewBox="0 0 24 24" fill="none" stroke="#FA541C" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3" fill="#FA541C"/></svg>`,
        '80-100': `<svg viewBox="0 0 24 24" fill="none" stroke="#FA541C" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`
    };

    types.forEach(type => {
        const goal = projectGoals[type] || { target_amount: 0, current_amount: 0, type_key: type };
        const pending = Math.max(0, goal.target_amount - goal.current_amount);
        const progress = goal.target_amount > 0 ? (goal.current_amount / goal.target_amount) * 100 : 0;

        totalPending += pending;

        const isCompleted = Number(goal.target_amount) > 0 && Number(goal.current_amount) >= Number(goal.target_amount);

        const card = document.createElement('div');
        card.className = `keyword-card ${isCompleted ? 'completed' : ''} ${currentProjectIsPaused ? 'is-paused' : ''}`;
        card.setAttribute('data-type', type);

        const displayType = type === '0-100' ? '0-100%' : type;
        const iconSvg = cardIcons[type] || cardIcons['80-100'];
        const disabledAttr = currentProjectIsPaused ? 'disabled' : '';

        card.innerHTML = `
            <div class="card-header-row">
                <div class="card-title-group">
                    <span class="card-title-text">${displayType}</span>
                    <button class="delete-type-btn" title="Excluir Categoria ${displayType}" data-type-key="${type}">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14">
                            <polyline points="3 6 5 6 21 6"/>
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                        </svg>
                    </button>
                </div>
                <div class="card-badge-circle">
                    ${iconSvg}
                </div>
            </div>
            
            <div class="card-progress-wrapper">
                <div class="progress-track">
                    <div class="progress-fill-bar" style="width: ${Math.min(100, progress)}%"></div>
                </div>
                <div class="card-percentage-subtext">${Math.round(progress)}% concluído</div>
            </div>
            
            <div class="card-stats-grid">
                <div class="stat-item-col">
                    <span class="stat-num-val total">${goal.target_amount}</span>
                    <span class="stat-sublabel">Total</span>
                </div>
                <div class="stat-item-col">
                    <span class="stat-num-val feitos">${goal.current_amount}</span>
                    <span class="stat-sublabel">Feitos</span>
                </div>
                <div class="stat-item-col">
                    <span class="stat-num-val pendentes">${pending}</span>
                    <span class="stat-sublabel">Pendentes</span>
                </div>
            </div>

            <div class="card-inputs-row">
                <div class="input-box-group">
                    <label class="input-box-label">META</label>
                    <input type="number" class="input-box-field goal-input" value="${goal.target_amount}" min="0" ${disabledAttr}>
                </div>
                <div class="input-box-group">
                    <label class="input-box-label">FEITO</label>
                    <input type="number" class="input-box-field done-input" value="${goal.current_amount}" min="0" ${disabledAttr}>
                </div>
            </div>
        `;

        const delBtn = card.querySelector('.delete-type-btn');
        if (delBtn) {
            delBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                deleteTypeGoal(type);
            });
        }

        cardsContainer.appendChild(card);
    });

    // Add "+ Adicionar Categoria" card at the end of grid
    const addCard = document.createElement('div');
    addCard.className = 'add-type-card';
    addCard.innerHTML = `
        <div class="add-type-icon-box">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="24" height="24">
                <line x1="12" y1="5" x2="12" y2="19"/>
                <line x1="5" y1="12" x2="19" y2="12"/>
            </svg>
        </div>
        <span class="add-type-label">Adicionar Categoria</span>
    `;
    addCard.addEventListener('click', openAddTypeModal);
    cardsContainer.appendChild(addCard);

    const dailyGoalLabel = document.getElementById('dailyGoal');
    const totalPendingLabel = document.getElementById('totalPendingDisplay');
    const peopleInput = document.getElementById('peopleInput');
    const peopleCount = peopleInput ? Math.max(1, parseInt(peopleInput.value) || 1) : 1;

    // 1. Update Raw Total Pending (Top Badge)
    if (totalPendingLabel) {
        totalPendingLabel.textContent = totalPending;
    }

    // 2. Update Per-Person Goal (Footer)
    if (dailyGoalLabel) {
        const perPersonGoal = Math.ceil(totalPending / peopleCount);
        dailyGoalLabel.textContent = `${perPersonGoal}`;
        dailyGoalLabel.title = `Total: ${totalPending} / ${peopleCount} pessoas`;
    }
}

// Helper to recalculate without re-rendering everything
function recalculateTotal() {
    let total = 0;
    const cards = cardsContainer.querySelectorAll('.keyword-card');
    cards.forEach(card => {
        const target = parseInt(card.querySelector('.goal-input').value) || 0;
        const done = parseInt(card.querySelector('.done-input').value) || 0;
        const pending = target - done;

        // Toggle completed class immediately
        if (target > 0 && done >= target) {
            card.classList.add('completed');
        } else {
            card.classList.remove('completed');
        }

        // Update stats in place
        const totalEl = card.querySelector('.stat-item-col:nth-child(1) .stat-num-val');
        const doneEl = card.querySelector('.stat-item-col:nth-child(2) .stat-num-val');
        const pendingEl = card.querySelector('.stat-item-col:nth-child(3) .stat-num-val');
        if (totalEl) totalEl.textContent = target;
        if (doneEl) doneEl.textContent = done;
        if (pendingEl) pendingEl.textContent = pending;

        const progress = target > 0 ? (done / target) * 100 : 0;
        const fillBar = card.querySelector('.progress-fill-bar');
        const subtext = card.querySelector('.card-percentage-subtext');
        if (fillBar) fillBar.style.width = `${Math.min(100, progress)}%`;
        if (subtext) subtext.textContent = `${Math.round(progress)}% concluído`;

        total += pending;
    });

    const dailyGoalLabel = document.getElementById('dailyGoal');
    const totalPendingLabel = document.getElementById('totalPendingDisplay');
    const peopleInput = document.getElementById('peopleInput');
    const peopleCount = peopleInput ? Math.max(1, parseInt(peopleInput.value) || 1) : 1;

    if (totalPendingLabel) {
        totalPendingLabel.textContent = total;
    }

    if (dailyGoalLabel) {
        const perPersonGoal = Math.ceil(total / peopleCount);
        dailyGoalLabel.textContent = `${perPersonGoal}`;
        dailyGoalLabel.title = `Total: ${total} / ${peopleCount} pessoas`;
    }
}

function updateSummary(totalPending) {
    // Legacy support, updateUI already handles this
}

// --- Tab Logic ---

window.openTab = function (evt, tabName) {
    const tabContent = document.getElementsByClassName("tab-content");
    for (let i = 0; i < tabContent.length; i++) {
        tabContent[i].classList.remove("active");
    }

    const navItems = document.getElementsByClassName("nav-item");
    for (let i = 0; i < navItems.length; i++) {
        navItems[i].classList.remove("active");
    }

    const target = evt.currentTarget;
    document.getElementById(tabName).classList.add("active");
    target.classList.add("active");

    // Update Sliding Pill
    const slider = document.querySelector('.nav-slider');
    if (slider && target) {
        slider.style.left = target.offsetLeft + 'px';
        slider.style.width = target.offsetWidth + 'px';
    }

    if (tabName === 'tab-completed') {
        loadCompletedProjects();
    }
    if (tabName === 'tab-dashboard') {
        updateAggregateStats();
    }
};

// Internal function to init slider position with hover effect ("andar sobre as abas")
function initNavSlider() {
    const navContainer = document.querySelector('.floating-nav-container');
    const slider = document.querySelector('.nav-slider');
    const navItems = document.querySelectorAll('.nav-item');

    function positionSlider(element) {
        if (slider && element) {
            slider.style.left = element.offsetLeft + 'px';
            slider.style.width = element.offsetWidth + 'px';
        }
    }

    const activeBtn = document.querySelector('.nav-item.active');
    if (activeBtn) positionSlider(activeBtn);

    navItems.forEach(btn => {
        btn.addEventListener('mouseenter', () => positionSlider(btn));
    });

    if (navContainer) {
        navContainer.addEventListener('mouseleave', () => {
            const currentActive = document.querySelector('.nav-item.active');
            if (currentActive) positionSlider(currentActive);
        });
    }
}

// --- Completed Projects Logic ---

async function loadCompletedProjects(searchTerm = '') {
    const listContainer = document.getElementById('completedProjectsContainer') || document.getElementById('completedListContainer');
    if (!listContainer) return;

    listContainer.innerHTML = '<div class="loading-state">Buscando projetos...</div>';

    let query = sheetsDb
        .from('projects')
        .select('*')
        .eq('status', 'completed')
        .order('created_at', { ascending: false });

    if (searchTerm) {
        query = query.ilike('name', `%${searchTerm}%`);
    }

    const { data: projects, error } = await query;

    if (error) {
        listContainer.innerHTML = '<p>Erro ao carregar projetos.</p>';
        console.error(error);
        return;
    }

    if (!projects || projects.length === 0) {
        listContainer.innerHTML = '<p class="no-results">Nenhum projeto finalizado encontrado.</p>';
        return;
    }

    // Fetch goals for these projects to show details
    const projectIds = projects.map(p => p.id);
    const { data: allGoals, error: goalsError } = await sheetsDb
        .from('project_goals')
        .select('*')
        .in('project_id', projectIds);

    listContainer.innerHTML = '';
    projects.forEach(project => {
        const projectGoals = allGoals ? allGoals.filter(g => g.project_id === project.id) : [];

        const card = document.createElement('div');
        card.className = 'completed-card-modern';

        // Header with Name, Revert, and Delete
        const header = document.createElement('div');
        header.className = 'card-header-modern';

        const title = document.createElement('h4');
        title.textContent = project.name;

        const actionsGroup = document.createElement('div');
        actionsGroup.className = 'completed-card-actions';

        const restoreBtn = document.createElement('button');
        restoreBtn.className = 'restore-btn-modern';
        restoreBtn.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14">
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                <path d="M3 3v5h5"/>
            </svg>
            <span>Reverter</span>
        `;
        restoreBtn.title = 'Reverter projeto de volta para Em Andamento';
        restoreBtn.onclick = () => revertProject(project.id, project.name);

        const delBtn = document.createElement('button');
        delBtn.className = 'trash-btn-modern';
        delBtn.innerHTML = '🗑️';
        delBtn.title = 'Excluir registro';
        delBtn.onclick = () => deleteProject(project.id);

        actionsGroup.appendChild(restoreBtn);
        actionsGroup.appendChild(delBtn);

        header.appendChild(title);
        header.appendChild(actionsGroup);

        // Details Section (Mini-stats)
        const details = document.createElement('div');
        details.className = 'card-details-modern';

        // Dynamically get types from the project's goals
        let types = projectGoals.map(g => g.type_key.toString().replace(/%/g, '').trim());
        if (types.length === 0) types = ['0-20', '20-50', '50-80', '80-100'];
        types = [...new Set(types)].sort((a, b) => (parseInt(a.split('-')[0]) || 0) - (parseInt(b.split('-')[0]) || 0));

        types.forEach(type => {
            const goal = projectGoals.find(g => g.type_key.toString().replace(/%/g, '').trim() === type) || { current_amount: 0 };
            const displayType = type === '0-100' ? '0-100%' : type;
            const detailItem = document.createElement('div');
            detailItem.className = 'detail-badge';
            detailItem.innerHTML = `
                <span class="type-label">${displayType}:</span>
                <span class="type-value">${goal.current_amount}</span>
            `;
            details.appendChild(detailItem);
        });

        card.appendChild(header);
        card.appendChild(details);
        listContainer.appendChild(card);
    });
}

async function revertProject(projectId, projectName) {
    showConfirm(
        'Reverter Projeto',
        `Tem certeza que deseja reverter o projeto "${projectName}" de volta para a aba "Em Andamento"?`,
        async () => {
            const { error } = await sheetsDb
                .from('projects')
                .update({ status: 'active' })
                .eq('id', projectId);

            if (error) {
                console.error('Error reverting project:', error);
                showToast('Erro ao reverter projeto: ' + error.message);
                return;
            }

            showToast(`Projeto "${projectName}" revertido com sucesso! ↩️`);
            
            // Reload active projects
            await loadProjects();

            // Select the reverted project in projectSelect dropdown
            if (projectSelect) {
                projectSelect.value = projectId;
                await loadProjectData(projectId);
            }

            // Reload completed list
            const searchEl = document.getElementById('completedSearch');
            loadCompletedProjects(searchEl ? searchEl.value : '');

            // Switch to Andamento tab
            const progressTabBtn = document.querySelector('.nav-item[onclick*="tab-progress"]');
            if (progressTabBtn) {
                progressTabBtn.click();
            }

            await updateAggregateStats();
        }
    );
}

async function deleteProject(projectId) {
    showConfirm(
        'Apagar Projeto',
        'Tem certeza? Isso apagará o projeto e todas as metas permanentemente.',
        async () => {
            const { error: goalsError } = await sheetsDb
                .from('project_goals')
                .delete()
                .eq('project_id', projectId);

            if (goalsError) {
                showToast('Erro ao apagar metas: ' + goalsError.message);
                return;
            }

            const { error: projectError } = await sheetsDb
                .from('projects')
                .delete()
                .eq('id', projectId);

            if (projectError) {
                showToast('Erro ao apagar projeto: ' + projectError.message);
            } else {
                showToast('Projeto apagado!');

                if (projectId === currentProjectId) {
                    projectSelect.value = '';
                    loadProjectData(null);
                    loadProjects();
                }

                const searchEl = document.getElementById('completedSearch');
                if (searchEl) {
                    loadCompletedProjects(searchEl.value);
                }
                await updateAggregateStats();
            }
        }
    );
}

// --- New Utility Logic ---

let confirmCallback = null;

function showConfirm(title, message, onOk) {
    confirmTitleEl.textContent = title;
    confirmMessageEl.textContent = message;
    confirmModalEl.style.display = 'block';
    confirmCallback = onOk;
}

confirmOkBtn.addEventListener('click', async () => {
    confirmModalEl.style.display = 'none';
    if (confirmCallback) {
        await confirmCallback();
        confirmCallback = null;
    }
});

confirmCancelBtn.addEventListener('click', () => {
    confirmModalEl.style.display = 'none';
    confirmCallback = null;
});

function showToast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('show');
    setTimeout(() => {
        toastEl.classList.remove('show');
    }, 3000);
}

// --- Manage Access Logic ---

const accessControlModal = document.getElementById('accessControlModal');
const closeAccessSpan = document.getElementsByClassName('close-access')[0];
const saveAccessBtn = document.getElementById('saveAccessBtn');
const editProjectEmails = document.getElementById('editProjectEmails');

// --- Edit Type Logic ---
const editTypeModal = document.getElementById('editTypeModal');
const closeEditTypeSpan = document.getElementsByClassName('close-edit-type')[0];
const saveEditTypeBtn = document.getElementById('saveEditTypeBtn');
const editProjectTypeSelect = document.getElementById('editProjectType');

function openEditTypeModal() {
    if (!currentProjectId) {
        showToast('Selecione um projeto primeiro.');
        return;
    }

    // Determine current type by interrogating projectGoals keys
    const types = Object.keys(projectGoals);
    const isDiferenciado = types.some(t => t === '0-100' || t === '0-100%');

    editProjectTypeSelect.value = isDiferenciado ? 'diferenciado' : 'normal';
    editTypeModal.style.display = 'block';
}

async function saveEditType() {
    if (!currentProjectId) return;

    const isDiferenciado = editProjectTypeSelect.value === 'diferenciado';
    const initialTypes = isDiferenciado ? ['0-100%'] : ['0-20', '20-50', '50-80', '80-100'];

    // 1. Delete existing goals for this project
    const { error: deleteError } = await sheetsDb
        .from('project_goals')
        .delete()
        .eq('project_id', currentProjectId);

    if (deleteError) {
        showToast('Erro ao remover metas antigas: ' + deleteError.message);
        return;
    }

    // 2. Insert new goals
    const goalsToInsert = initialTypes.map(t => ({
        project_id: currentProjectId,
        type_key: t.replace(/%/g, '').trim(),
        target_amount: 0,
        current_amount: 0
    }));

    const { error: insertError } = await sheetsDb
        .from('project_goals')
        .insert(goalsToInsert);

    if (insertError) {
        showToast('Erro ao criar novas metas: ' + insertError.message);
    } else {
        showToast('Tipo de projeto alterado com sucesso!');
        editTypeModal.style.display = 'none';
        // Reload project data
        loadProjectData(currentProjectId);
        await updateAggregateStats();
    }
}

async function openAccessModal() {
    if (!currentProjectId) {
        showToast('Selecione um projeto primeiro.');
        return;
    }

    // Fetch current emails
    const { data, error } = await sheetsDb
        .from('projects')
        .select('allowed_emails')
        .eq('id', currentProjectId)
        .single();

    if (error) {
        showToast('Erro ao carregar dados: ' + error.message);
        return;
    }

    // Populate textarea
    editProjectEmails.value = data.allowed_emails || '';
    accessControlModal.style.display = 'block';
}

async function saveAccess() {
    if (!currentProjectId) return;

    // Split by comma, newline, semicolon, or pip. Filter empty.
    const rawValue = editProjectEmails.value;
    const emails = rawValue
        .split(/[\n,;]+/)                 // Split by separators
        .map(e => e.trim().toLowerCase()) // Clean
        .filter(e => e.length > 0)        // Remove empty
        .join(',');                       // Join back with simple comma

    const { error } = await sheetsDb
        .from('projects')
        .update({ allowed_emails: emails })
        .eq('id', currentProjectId);

    if (error) {
        showToast('Erro ao salvar: ' + error.message);
    } else {
        showToast('Acesso atualizado!');
        accessControlModal.style.display = 'none';
    }
}

// Reuse existing updateAggregateStats code...
async function updateAggregateStats() {
    // 1. Total Keywords (current_amount summed across all non-system goals)
    const { data: goals, error: ge } = await sheetsDb
        .from('project_goals')
        .select('type_key, current_amount')
        .neq('type_key', '__pause_meta__');
    const totalKW = goals ? goals.reduce((acc, g) => acc + (g.current_amount || 0), 0) : 0;

    // 2. Projects Adicionados (Total count of active + completed projects)
    const { count: totalAdded, error: ae } = await sheetsDb.from('projects').select('*', { count: 'exact', head: true });

    // 3. Projects Finalizados (count of 'completed')
    const { count: totalFinished, error: fe } = await sheetsDb.from('projects').select('*', { count: 'exact', head: true }).eq('status', 'completed');

    // 4. Average Active Completion Time (Excluding Pauses)
    const { data: completedProjects } = await sheetsDb
        .from('projects')
        .select('id, created_at, sync_requested_at')
        .eq('status', 'completed');

    const { data: pauseGoals } = await sheetsDb
        .from('project_goals')
        .select('project_id, target_amount, current_amount')
        .eq('type_key', '__pause_meta__');

    let totalActiveSeconds = 0;
    let validCount = 0;

    if (completedProjects && completedProjects.length > 0) {
        completedProjects.forEach(p => {
            if (!p.created_at) return;
            const createdMs = new Date(p.created_at).getTime();
            const completedMs = p.sync_requested_at ? new Date(p.sync_requested_at).getTime() : createdMs;
            const grossSeconds = Math.max(0, (completedMs - createdMs) / 1000);

            const pauseMeta = pauseGoals ? pauseGoals.find(g => g.project_id === p.id) : null;
            let pausedSeconds = pauseMeta ? Number(pauseMeta.target_amount || 0) : 0;
            if (pauseMeta && Number(pauseMeta.current_amount) > 0) {
                const nowEpoch = Math.floor(Date.now() / 1000);
                pausedSeconds += Math.max(0, nowEpoch - Number(pauseMeta.current_amount));
            }

            const netActiveSeconds = Math.max(0, grossSeconds - pausedSeconds);
            totalActiveSeconds += netActiveSeconds;
            validCount++;
        });
    }

    const avgSeconds = validCount > 0 ? totalActiveSeconds / validCount : 0;

    if (totalKeywordsDoneEl) totalKeywordsDoneEl.textContent = totalKW.toLocaleString();
    if (document.getElementById('totalProjectsAdded')) document.getElementById('totalProjectsAdded').textContent = `${totalAdded || 0} adicionados`;
    if (document.getElementById('totalProjectsFinished')) document.getElementById('totalProjectsFinished').textContent = `${totalFinished || 0} feitos`;
    if (document.getElementById('avgCompletionTime')) document.getElementById('avgCompletionTime').textContent = formatDuration(avgSeconds);
}

function formatDuration(totalSec) {
    if (!totalSec || totalSec <= 0) return '0m';
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);

    if (days > 0) {
        return `${days}d ${hours}h`;
    } else if (hours > 0) {
        return `${hours}h ${minutes}m`;
    } else {
        return `${minutes}m`;
    }
}


// --- Event Listeners ---

function setupEventListeners() {
    projectSelect.addEventListener('change', (e) => loadProjectData(e.target.value));

    createProjectBtn.addEventListener('click', () => {
        newProjectModal.style.display = 'block';
        autoFillNewProjectEmails();
    });
    if (newProjectWebhookSelect) {
        newProjectWebhookSelect.addEventListener('change', autoFillNewProjectEmails);
    }

    const saveSettingsBtn = document.getElementById('saveSettingsBtn');
    if (saveSettingsBtn) {
        saveSettingsBtn.addEventListener('click', saveGroupSettings);
    }

    closeModalSpan.addEventListener('click', () => newProjectModal.style.display = 'none');
    const cancelCreateProjectBtn = document.getElementById('cancelCreateProjectBtn');
    if (cancelCreateProjectBtn) cancelCreateProjectBtn.addEventListener('click', () => newProjectModal.style.display = 'none');

    const togglePauseBtn = document.getElementById('togglePauseBtn');
    if (togglePauseBtn) togglePauseBtn.addEventListener('click', toggleProjectPause);

    const manageAccessBtn = document.getElementById('manageAccessBtn');
    if (manageAccessBtn) manageAccessBtn.addEventListener('click', openAccessModal);

    const editTypeBtn = document.getElementById('editTypeBtn');
    if (editTypeBtn) editTypeBtn.addEventListener('click', openEditTypeModal);
    if (closeEditTypeSpan) closeEditTypeSpan.addEventListener('click', () => editTypeModal.style.display = 'none');
    const cancelEditTypeBtn = document.getElementById('cancelEditTypeBtn');
    if (cancelEditTypeBtn) cancelEditTypeBtn.addEventListener('click', () => editTypeModal.style.display = 'none');
    if (saveEditTypeBtn) saveEditTypeBtn.addEventListener('click', saveEditType);

    if (closeAccessSpan) closeAccessSpan.addEventListener('click', () => accessControlModal.style.display = 'none');
    const cancelAccessBtn = document.getElementById('cancelAccessBtn');
    if (cancelAccessBtn) cancelAccessBtn.addEventListener('click', () => accessControlModal.style.display = 'none');
    if (saveAccessBtn) saveAccessBtn.addEventListener('click', saveAccess);

    const fillEsporadicoAccessBtn = document.getElementById('fillEsporadicoAccessBtn');
    if (fillEsporadicoAccessBtn) {
        fillEsporadicoAccessBtn.addEventListener('click', () => {
            const editEmailsTextarea = document.getElementById('editProjectEmails');
            if (editEmailsTextarea) editEmailsTextarea.value = (groupSettings.esporadico || []).join('\n');
        });
    }

    const fillFixoAccessBtn = document.getElementById('fillFixoAccessBtn');
    if (fillFixoAccessBtn) {
        fillFixoAccessBtn.addEventListener('click', () => {
            const editEmailsTextarea = document.getElementById('editProjectEmails');
            if (editEmailsTextarea) editEmailsTextarea.value = (groupSettings.fixo || []).join('\n');
        });
    }

    const addTypeModal = document.getElementById('addTypeModal');
    const closeAddTypeBtn = document.querySelector('.close-add-type');
    const cancelAddTypeBtn = document.getElementById('cancelAddTypeBtn');
    const saveAddTypeBtn = document.getElementById('saveAddTypeBtn');

    if (closeAddTypeBtn) closeAddTypeBtn.addEventListener('click', closeAddTypeModal);
    if (cancelAddTypeBtn) cancelAddTypeBtn.addEventListener('click', closeAddTypeModal);
    if (saveAddTypeBtn) saveAddTypeBtn.addEventListener('click', confirmAddType);

    window.addEventListener('click', (e) => {
        if (e.target == newProjectModal) newProjectModal.style.display = 'none';
        if (e.target == accessControlModal) accessControlModal.style.display = 'none';
        if (e.target == editTypeModal) editTypeModal.style.display = 'none';
        if (e.target == addTypeModal) closeAddTypeModal();
    });

    confirmCreateProjectBtn.addEventListener('click', () => createProject(newProjectNameInput.value));

    const finishBtn = document.getElementById('finishProjectBtn');
    if (finishBtn) {
        finishBtn.addEventListener('click', finishProject);
    }

    const deleteActiveBtn = document.getElementById('deleteActiveProjectBtn');
    if (deleteActiveBtn) {
        deleteActiveBtn.addEventListener('click', () => {
            if (currentProjectId) {
                deleteProject(currentProjectId);
            } else {
                showToast('Selecione um projeto para apagar.');
            }
        });
    }

    saveGoalsBtn.addEventListener('click', saveGoals);

    // Global Keyboard Shortcuts
    // CTRL + B = Salvar Metas
    // CTRL + X = Novo Projeto
    window.addEventListener('keydown', (e) => {
        const isCtrlOrCmd = e.ctrlKey || e.metaKey;
        if (isCtrlOrCmd) {
            const key = e.key.toLowerCase();
            if (key === 'b') {
                e.preventDefault();
                if (saveGoalsBtn) {
                    saveGoalsBtn.click();
                }
            } else if (key === 'x') {
                e.preventDefault();
                if (createProjectBtn) {
                    createProjectBtn.click();
                }
            }
        }
    });

    const etaInput = document.getElementById('eta-input');
    if (etaInput) {
        etaInput.addEventListener('change', (e) => updateETA(e.target.value));
    }

    // Add listeners for dynamic calculation on card inputs
    cardsContainer.addEventListener('input', (e) => {
        if (e.target.classList.contains('goal-input') || e.target.classList.contains('done-input')) {
            recalculateTotal();
        }
    });

    // Completed Search
    const searchInput = document.getElementById('completedSearch');
    if (searchInput) {
        searchInput.addEventListener('input', (e) => loadCompletedProjects(e.target.value));
    }

    // Workload Copy
    const copyBtn = document.getElementById('copyWorkloadBtn');
    if (copyBtn) {
        copyBtn.addEventListener('click', calculateAndCopyWorkload);
    }

    async function updateTeamSize(size) {
        if (!currentProjectId) return;
        const teamSize = parseInt(size) || 1;

        const { error } = await sheetsDb
            .from('projects')
            .update({ team_size: teamSize })
            .eq('id', currentProjectId);

        if (error) {
            console.error('Error updating team size:', error);
            showToast('Erro ao salvar tamanho da equipe.');
        } else {
            // showToast('Equipe atualizada!'); // Optional: feedback
        }
    }



    // Recalculate daily goal when people count changes
    const peopleInput = document.getElementById('peopleInput');
    if (peopleInput) {
        peopleInput.addEventListener('input', updateUI);
        peopleInput.addEventListener('change', (e) => updateTeamSize(e.target.value));
    }

    // Report Generation Click Listener
    const pendingBadge = document.querySelector('.daily-goal-badge');
    if (pendingBadge) {
        pendingBadge.addEventListener('click', generateAndCopyReport);
    }
}

// Image Generation Logic
function generateAndCopyReport() {
    try {
        if (!currentProjectId) {
            showToast('Selecione um projeto para gerar relatório.');
            return;
        }

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');

        // Configuration
        const CARD_W = 280;
        const CARD_H = 180;
        const GAP = 20;
        const MARGIN = 20;
        const HEADER_H = 60; // Space for Project Name
        const types = Object.keys(projectGoals).sort((a, b) => (parseInt(a.split('-')[0]) || 0) - (parseInt(b.split('-')[0]) || 0));
        const numCards = types.length || 1;

        // Canvas Size
        canvas.width = MARGIN * 2 + (CARD_W * numCards) + (GAP * Math.max(0, numCards - 1));
        canvas.height = MARGIN * 2 + CARD_H + HEADER_H;

        // Background
        ctx.fillStyle = '#f0f2f5'; // Light gray background
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        // Fonts
        const fontMain = 'bold 24px "Segoe UI", sans-serif';
        const fontLabel = '12px "Segoe UI", sans-serif';
        const fontHeader = 'bold 20px "Segoe UI", sans-serif';
        const fontProgress = '14px "Segoe UI", sans-serif';
        const fontTitle = 'bold 32px "Segoe UI", sans-serif';

        // Draw Project Name
        let projectName = 'Projeto';
        const projSelect = document.getElementById('projectSelect');
        if (projSelect && projSelect.selectedOptions && projSelect.selectedOptions.length > 0) {
            projectName = projSelect.selectedOptions[0].textContent;
            if (projectName === 'Selecione um projeto...') projectName = 'Projeto';
        }

        ctx.fillStyle = '#333333';
        ctx.font = fontTitle;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(projectName, canvas.width / 2, MARGIN);

        // Draw Cards
        types.forEach((type, index) => {
            const goal = projectGoals[type] || { target_amount: 0, current_amount: 0 };
            const target = Number(goal.target_amount);
            const current = Number(goal.current_amount);
            const pending = target - current;
            const percent = target > 0 ? Math.round((current / target) * 100) : 0;
            const isCompleted = target > 0 && current >= target;

            const x = MARGIN + index * (CARD_W + GAP);
            const y = MARGIN + HEADER_H; // Shift down

            // Card Container
            // Completed = Gray, Active = White
            ctx.fillStyle = isCompleted ? '#f0f0f0' : '#ffffff';

            // Draw Rounded Rect for Card
            ctx.beginPath();
            ctx.roundRect(x, y, CARD_W, CARD_H, 8);
            ctx.fill();

            // Header (Blue) - Rounded Top
            ctx.fillStyle = '#2196f3';
            ctx.beginPath();
            ctx.roundRect(x, y, CARD_W, 45, [8, 8, 0, 0]);
            ctx.fill();

            const displayType = type === '0-100' ? '0-100%' : type;

            // Header Text
            ctx.fillStyle = '#ffffff';
            ctx.font = fontHeader;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(displayType, x + CARD_W / 2, y + 22.5);

            // Progress Bar Track
            const barY = y + 70;
            const barH = 10;
            const barMargin = 20;
            const barW = CARD_W - (barMargin * 2);

            ctx.fillStyle = '#e0e0e0';
            ctx.beginPath();
            ctx.roundRect(x + barMargin, barY, barW, barH, 5);
            ctx.fill();

            // Progress Bar Fill
            const fillW = (percent / 100) * barW;
            ctx.fillStyle = '#2196f3';
            ctx.beginPath();
            ctx.roundRect(x + barMargin, barY, fillW, barH, 5);
            ctx.fill();

            // Progress Text
            ctx.fillStyle = '#666666';
            ctx.font = fontProgress;
            ctx.fillText(`${current}/${target} (${percent}%)`, x + CARD_W / 2, barY + 25);

            // Stats Row
            const statsY = y + 130;

            // Helper for Stat Item
            function drawStat(label, value, color, posX) {
                // Value
                ctx.fillStyle = color;
                ctx.font = fontMain;
                ctx.textAlign = 'center'; // Ensure alignment
                ctx.fillText(value, posX, statsY);
                // Label
                ctx.fillStyle = '#888888';
                ctx.font = fontLabel;
                ctx.fillText(label, posX, statsY + 20);
            }

            const colW = CARD_W / 3;
            // Total
            drawStat('Total', target, '#333333', x + colW * 0.5);
            // Feitos
            drawStat('Feitos', current, '#4caf50', x + colW * 1.5);
            // Pendente
            drawStat('Pendente', pending, '#f44336', x + colW * 2.5);

            // Overlay for Completed
            if (isCompleted) {
                // Semi-transparent Overlay
                ctx.fillStyle = 'rgba(255, 255, 255, 0.4)';
                ctx.beginPath();
                ctx.roundRect(x, y, CARD_W, CARD_H, 8);
                ctx.fill();

                // Large X
                ctx.strokeStyle = 'rgba(76, 224, 137, 0.8)'; // Green
                ctx.lineWidth = 15;
                ctx.lineCap = 'round';
                ctx.beginPath();
                const p = 40; // padding
                ctx.moveTo(x + p, y + p + 20); // Adjust Y for header
                ctx.lineTo(x + CARD_W - p, y + CARD_H - p);
                ctx.moveTo(x + CARD_W - p, y + p + 20);
                ctx.lineTo(x + p, y + CARD_H - p);
                ctx.stroke();
            }
        });

        // Copy to Clipboard
        canvas.toBlob(blob => {
            if (!blob) {
                showToast('Erro ao gerar imagem.');
                return;
            }

            try {
                const item = new ClipboardItem({ 'image/png': blob });
                navigator.clipboard.write([item]).then(() => {
                    showToast('Relatório copiado (Imagem)! 📋');
                }).catch(err => {
                    console.error('Clipboard write failed:', err);
                    showToast('Erro ao copiar imagem (Permissão?).');
                });
            } catch (e) {
                console.error(e);
                showToast('Navegador não suporta copy de imagem.');
            }
        });

    } catch (err) {
        console.error('Error generating report:', err);
        showToast('Erro no relatório: ' + err.message);
    }
}

function calculateAndCopyWorkload() {
    const peopleCount = parseInt(document.getElementById('peopleInput').value) || 1;
    if (peopleCount < 1) return;

    const cards = cardsContainer.querySelectorAll('.keyword-card');
    let text = `total para: ${peopleCount} pessoas\n`;

    cards.forEach(card => {
        const typeKey = card.getAttribute('data-type');
        const target = parseInt(card.querySelector('.goal-input').value) || 0;
        const done = parseInt(card.querySelector('.done-input').value) || 0;
        const pending = Math.max(0, target - done);

        const share = Math.ceil(pending / peopleCount);
        const typeLabel = typeKey.includes('%') ? typeKey : typeKey + '%';

        text += `${typeLabel} = ${share}\n`;
    });

    navigator.clipboard.writeText(text).then(() => {
        showToast('Copiado para a área de transferência!');
    }).catch(err => {
        console.error('Erro ao copiar', err);
        showToast('Erro ao copiar texto.');
    });
}

function openAddTypeModal() {
    if (!currentProjectId) {
        showToast('Selecione um projeto primeiro.');
        return;
    }
    const modal = document.getElementById('addTypeModal');
    const typeInput = document.getElementById('newTypeNameInput');
    const targetInput = document.getElementById('newTypeTargetInput');
    if (typeInput) typeInput.value = '';
    if (targetInput) targetInput.value = '0';
    if (modal) modal.style.display = 'block';
}

function closeAddTypeModal() {
    const modal = document.getElementById('addTypeModal');
    if (modal) modal.style.display = 'none';
}

async function confirmAddType() {
    if (!currentProjectId) {
        showToast('Selecione um projeto primeiro.');
        closeAddTypeModal();
        return;
    }

    const typeInput = document.getElementById('newTypeNameInput');
    const targetInput = document.getElementById('newTypeTargetInput');

    const rawType = typeInput.value.trim();
    if (!rawType) {
        showToast('Informe o nome da categoria.');
        return;
    }

    if (rawType.startsWith('__')) {
        showToast('Nome de categoria reservado.');
        return;
    }

    const targetAmount = parseInt(targetInput.value) || 0;

    const goalData = {
        project_id: currentProjectId,
        type_key: rawType,
        target_amount: targetAmount,
        current_amount: 0
    };

    const existing = projectGoals[rawType];
    if (existing && existing.id) {
        goalData.id = existing.id;
    }

    const { data, error } = await sheetsDb
        .from('project_goals')
        .upsert([goalData])
        .select();

    if (error) {
        showToast('Erro ao adicionar categoria: ' + error.message);
    } else {
        if (data && data[0]) {
            projectGoals[rawType] = data[0];
        } else {
            projectGoals[rawType] = goalData;
        }
        closeAddTypeModal();
        updateUI();
        updateAggregateStats();
        showToast(`Categoria "${rawType}" adicionada!`);
    }
}

async function deleteTypeGoal(typeKey) {
    if (!currentProjectId) return;

    showConfirm(
        'Excluir Categoria',
        `Tem certeza que deseja excluir a categoria "${typeKey}" deste projeto?`,
        async () => {
            const goal = projectGoals[typeKey];
            if (goal && goal.id) {
                const { error } = await sheetsDb
                    .from('project_goals')
                    .delete()
                    .eq('id', goal.id);

                if (error) {
                    showToast('Erro ao excluir categoria: ' + error.message);
                    return;
                }
            }

            delete projectGoals[typeKey];
            updateUI();
            updateAggregateStats();
            showToast(`Categoria "${typeKey}" excluída!`);
        }
    );
}

// Run
init();
