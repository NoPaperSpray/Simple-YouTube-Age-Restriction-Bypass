// User needs to confirm the unlock process on embedded player?
export let ENABLE_UNLOCK_CONFIRMATION_EMBED = true;

// Show notification?
export let ENABLE_UNLOCK_NOTIFICATION = true;

// Disable content warnings?
export let SKIP_CONTENT_WARNINGS = true;

// These are the proxy servers that are sometimes required to unlock videos with age restrictions.
// You can host your own account proxy instance. See https://github.com/zerodytrash/Simple-YouTube-Age-Restriction-Bypass/tree/main/account-proxy
// To learn what information is transferred, please read: https://github.com/zerodytrash/Simple-YouTube-Age-Restriction-Bypass#privacy
export let ACCOUNT_PROXY_SERVER_HOST = 'https://youtube-proxy.zerody.one';
export let VIDEO_PROXY_SERVER_HOST = 'https://ny.4everproxy.com';

// WORKAROUND: Do not treeshake
export default window[Symbol()] = {
    ENABLE_UNLOCK_CONFIRMATION_EMBED,
    ENABLE_UNLOCK_NOTIFICATION,
    SKIP_CONTENT_WARNINGS,
    ACCOUNT_PROXY_SERVER_HOST,
    VIDEO_PROXY_SERVER_HOST,
};

if (__BUILD_TARGET__ === 'WEB_EXTENSION') {
    // This allows the extension to override the settings that can be set via the extension popup.
    function applyConfig(options) {
        for (const option in options) {
            switch (option) {
                case 'unlockNotification':
                    ENABLE_UNLOCK_NOTIFICATION = options[option];
                    break;
                case 'unlockConfirmation':
                    ENABLE_UNLOCK_CONFIRMATION_EMBED = options[option];
                    break;
                case 'skipContentWarnings':
                    SKIP_CONTENT_WARNINGS = options[option];
                    break;
            }
        }
    }

    // Apply initial extension configuration
    applyConfig(window.SYARB_CONFIG);

    // Listen for config changes
    window.addEventListener('SYARB_CONFIG_CHANGE', (e) => applyConfig(e.detail));
}
