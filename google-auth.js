const GOOGLE_CLIENT_ID = '943451027592-neadr6hjap5hplh8njeocte1597nqohi.apps.googleusercontent.com';
const GOOGLE_SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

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

export async function getGoogleSheetsToken() {
    if (!hasGoogleSheetsToken()) {
        throw new Error('Conecte-se ao Google Sheets para continuar.');
    }
    return accessToken;
}

export async function connectGoogleSheets() {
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
                resolve(accessToken);
            },
            error_callback: error => reject(new Error(error.message || 'Falha ao autenticar com o Google.'))
        });

        tokenClient.requestAccessToken({ prompt: '' });
    });
}
