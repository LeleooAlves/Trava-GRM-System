const GOOGLE_CLIENT_ID = '943451027592-neadr6hjap5hplh8njeocte1597nqohi.apps.googleusercontent.com';
const GOOGLE_SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const GOOGLE_CONNECTED_KEY = 'grm_google_sheets_connected';

let accessToken = null;
let tokenExpiresAt = 0;
let identityScriptPromise = null;

function loadGoogleIdentity() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (identityScriptPromise) return identityScriptPromise;

    identityScriptPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.defer = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('Não foi possível carregar a autenticação do Google.'));
        document.head.appendChild(script);
    });

    return identityScriptPromise;
}

export function hasGoogleSheetsToken() {
    return Boolean(accessToken && Date.now() < tokenExpiresAt);
}

export function hasGoogleSheetsSession() {
    return localStorage.getItem(GOOGLE_CONNECTED_KEY) === 'true';
}

export async function getGoogleSheetsToken() {
    if (!hasGoogleSheetsToken()) {
        throw new Error('Conecte-se ao Google Sheets para continuar.');
    }
    return accessToken;
}

export async function connectGoogleSheets({ forcePrompt = false } = {}) {
    await loadGoogleIdentity();

    return new Promise((resolve, reject) => {
        const tokenClient = window.google.accounts.oauth2.initTokenClient({
            client_id: GOOGLE_CLIENT_ID,
            scope: GOOGLE_SHEETS_SCOPE,
            callback: response => {
                if (response.error) {
                    reject(new Error(response.error_description || response.error));
                    return;
                }
                if (!response.access_token) {
                    reject(new Error('O Google não retornou um token de acesso.'));
                    return;
                }
                accessToken = response.access_token;
                tokenExpiresAt = Date.now() + (Number(response.expires_in) || 3600) * 1000;
                localStorage.setItem(GOOGLE_CONNECTED_KEY, 'true');
                resolve(accessToken);
            },
            error_callback: error => reject(new Error(error.message || 'Falha ao autenticar com o Google.'))
        });

        tokenClient.requestAccessToken({ prompt: forcePrompt ? 'consent' : (hasGoogleSheetsSession() ? '' : 'consent') });
    });
}

export async function restoreGoogleSheetsSession() {
    if (!hasGoogleSheetsSession()) return false;
    try {
        await connectGoogleSheets();
        return true;
    } catch (error) {
        // GIS may require a user gesture to issue a new access token.
        return false;
    }
}
