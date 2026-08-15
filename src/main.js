// Leave config on top
import './config.js';
import * as thumbnailFix from './components/thumbnailFix.js';
import * as nextUnlocker from './components/unlocker/next.js';
import * as playerUnlocker from './components/unlocker/player.js';
import * as proxy from './components/unlocker/proxy.js';
import * as config from './config.js';
import * as logger from './logger.js';
import { createDeepCopy, GOOGLE_AUTH_HEADER_NAMES } from './utils.js';

/**
 * And here we deal with YouTube's crappy initial data (present in page source) and the problems that occur when intercepting that data.
 * YouTube has some protections in place that make it difficult to intercept and modify the global ytInitialPlayerResponse variable.
 * The easiest way would be to set a descriptor on that variable to change the value directly on declaration.
 * But some adblockers define their own descriptors on the ytInitialPlayerResponse variable, which makes it hard to register another descriptor on it.
 * As a workaround only the relevant playerResponse property of the ytInitialPlayerResponse variable will be intercepted.
 * This is achieved by defining a descriptor on the object prototype for that property, which affects any object with a `playerResponse` property.
 */
interceptObjectProperty('playerResponse', (obj, playerResponse) => {
    // Only process age-restricted player responses.
    // YouTube also assigns the `playerResponse` property to other objects (e.g. for the comment section or on scroll),
    // which must not be touched, otherwise the page breaks. See https://github.com/zerodytrash/Simple-YouTube-Age-Restriction-Bypass/issues/308
    if (!playerUnlocker.isAgeRestricted(playerResponse)) {
        return playerResponse;
    }

    logger.info(`playerResponse property set, contains sidebar: ${!!obj.response}`);

    // The same object also contains the sidebar data and video description
    if (obj.response) processYtData(obj.response);

    playerResponse.unlocked = false;
    processYtData(playerResponse);

    // If the script is executed too late and the bootstrap data has already been processed,
    // a reload of the player can be forced by creating a deep copy of the object.
    // This is especially relevant if the userscript manager does not handle the `@run-at document-start` correctly.
    return playerResponse.unlocked ? createDeepCopy(playerResponse) : playerResponse;
});

// The global `ytInitialData` variable can be modified on the fly.
// It contains search results, sidebar data and meta information
// Not really important but fixes https://github.com/zerodytrash/Simple-YouTube-Age-Restriction-Bypass/issues/127
window.addEventListener('DOMContentLoaded', () => {
    if (window.ytInitialData) {
        processYtData(window.ytInitialData);
    }
});

const nativeJSONParse = JSON.parse;
window.JSON.parse = function(...args) {
    const data = nativeJSONParse.apply(this, args);
    processYtData(data);
    return data;
};

const nativeXhrOpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function(...args) {
    let [method, url] = args;
    try {
        if (typeof url === 'string') {
            if (url.indexOf('/') === 0) {
                url = window.location.origin + url;
            }

            if (url.indexOf('https://') !== -1) {
                const modifiedUrl = handleXhrOpen(method, url, this);

                if (modifiedUrl) {
                    args[1] = modifiedUrl;
                }
            }
        }
    } catch (err) {
        logger.error(err, `Failed to intercept XMLHttpRequest.open()`);
    }
    return nativeXhrOpen.apply(this, args);
};

const nativeRequest = window.Request;
window.Request = new Proxy(nativeRequest, {
    construct(target, args) {
        let [url, options] = args;
        try {
            if (typeof url === 'string') {
                if (url.indexOf('/') === 0) {
                    url = window.location.origin + url;
                }

                if (url.indexOf('https://') !== -1) {
                    const modifiedUrl = handleFetchRequest(url, options);

                    if (modifiedUrl) {
                        args[0] = modifiedUrl;
                    }
                }
            }
        } catch (err) {
            logger.error(err, `Failed to intercept Request()`);
        }

        return Reflect.construct(target, args);
    },
});

function processYtData(ytData) {
    try {
        if (playerUnlocker.isPlayerObject(ytData) && playerUnlocker.isAgeRestricted(ytData)) {
            return playerUnlocker.unlockResponse(ytData);
        }
    } catch (err) {
        logger.error(err, 'Video unlock failed');
    }

    try {
        // Only process the sidebar when a player has been unlocked before,
        // otherwise similar structured data (e.g. comment continuations) would be processed and break the page.
        if (playerUnlocker.lastPlayerUnlockVideoId && nextUnlocker.isWatchNextObject(ytData) && nextUnlocker.isWatchNextSidebarEmpty(ytData)) {
            nextUnlocker.unlockResponse(ytData);
        }
    } catch (err) {
        logger.error(err, 'Sidebar unlock failed');
    }

    try {
        // Unlock blurry video thumbnails in search results
        if (isSearchResult(ytData)) {
            thumbnailFix.processThumbnails(ytData);
        }
    } catch (err) {
        logger.error(err, 'Thumbnail unlock failed');
    }
}

function interceptObjectProperty(prop, onSet) {
    // Allow other userscripts to decorate this descriptor, if they do something similar
    const dataKey = '__SYARB_' + prop;
    const { get: getter, set: setter } = Object.getOwnPropertyDescriptor(Object.prototype, prop) ?? {
        set(value) {
            this[dataKey] = value;
        },
        get() {
            return this[dataKey];
        },
    };

    // Intercept the given property on any object
    // The assigned attribute value and the context (enclosing object) are passed to the onSet function.
    Object.defineProperty(Object.prototype, prop, {
        set(value) {
            setter.call(this, value ? onSet(this, value) : value);
        },
        get() {
            return getter.call(this);
        },
        configurable: true,
    });
}

function isSearchResult(parsedData) {
    return (
        typeof parsedData?.contents?.twoColumnSearchResultsRenderer === 'object' // Desktop initial results
        || parsedData?.contents?.sectionListRenderer?.targetId === 'search-feed' // Mobile initial results
        || parsedData?.onResponseReceivedCommands?.find((x) => x.appendContinuationItemsAction)?.appendContinuationItemsAction?.targetId === 'search-feed' // Desktop & Mobile scroll continuation
    );
}

function attachGenericInterceptor(obj, prop, onCall) {
    if (!obj || typeof obj[prop] !== 'function') {
        return;
    }

    const original = obj[prop];

    obj[prop] = function(...args) {
        try {
            onCall(args);
        } catch {}
        original.apply(this, args);
    };
}

/**
 *  Handles XMLHttpRequests and
 * - Rewrite Googlevideo URLs to Proxy URLs (if necessary)
 * - Store auth headers for the authentication of further unlock requests.
 * - Add "content check ok" flags to request bodys
 */
function handleXhrOpen(method, url, xhr) {
    const url_obj = new URL(url);

    let proxyUrl = unlockGoogleVideo(url_obj);
    if (proxyUrl) {
        // Exclude credentials from XMLHttpRequest
        Object.defineProperty(xhr, 'withCredentials', {
            set: () => {},
            get: () => false,
        });
        return proxyUrl.toString();
    }

    if (url_obj.pathname.startsWith('/youtubei/')) {
        // Store auth headers in storage for further usage.
        attachGenericInterceptor(xhr, 'setRequestHeader', ([key, value]) => {
            if (GOOGLE_AUTH_HEADER_NAMES.includes(key)) {
                localStorage.setItem('SYARB_' + key, JSON.stringify(value));
            }
        });
    }

    if (config.SKIP_CONTENT_WARNINGS && method === 'POST' && ['/youtubei/v1/player', '/youtubei/v1/next'].includes(url_obj.pathname)) {
        // Add content check flags to player and next request (this will skip content warnings)
        attachGenericInterceptor(xhr, 'send', (args) => {
            if (typeof args[0] === 'string') {
                args[0] = setContentCheckOk(args[0]);
            }
        });
    }
}

/**
 *  Handles Fetch requests and
 * - Rewrite Googlevideo URLs to Proxy URLs (if necessary)
 * - Store auth headers for the authentication of further unlock requests.
 * - Add "content check ok" flags to request bodys
 */
function handleFetchRequest(url, requestOptions) {
    const url_obj = new URL(url);

    const newGoogleVideoUrl = unlockGoogleVideo(url_obj);
    if (newGoogleVideoUrl) {
        // Exclude credentials from Fetch Request
        if (requestOptions.credentials) {
            requestOptions.credentials = 'omit';
        }
        return newGoogleVideoUrl.toString();
    }

    if (url_obj.pathname.startsWith('/youtubei/') && requestOptions?.headers) {
        // Store auth headers in authStorage for further usage.
        for (const key in requestOptions.headers) {
            if (GOOGLE_AUTH_HEADER_NAMES.includes(key)) {
                localStorage.setItem('SYARB_' + key, JSON.stringify(requestOptions.headers[key]));
            }
        }
    }

    if (config.SKIP_CONTENT_WARNINGS && ['/youtubei/v1/player', '/youtubei/v1/next'].includes(url_obj.pathname)) {
        // Add content check flags to player and next request (this will skip content warnings)
        requestOptions.body = setContentCheckOk(requestOptions.body);
    }
}

function isGoogleVideoUrl(url) {
    return url.host.includes('.googlevideo.com');
}

function isGoogleVideoUnlockRequired(googleVideoUrl, lastProxiedGoogleVideoId) {
    const urlParams = new URLSearchParams(googleVideoUrl.search);
    const hasGcrFlag = urlParams.get('gcr');
    const wasUnlockedByAccountProxy = urlParams.get('id') === lastProxiedGoogleVideoId;

    return hasGcrFlag && wasUnlockedByAccountProxy;
}

/**
 * If the account proxy was used to retrieve the video info, the following applies:
 * some video files (mostly music videos) can only be accessed from IPs in the same country as the innertube api request (/youtubei/v1/player) was made.
 * to get around this, the googlevideo URL will be replaced with a web-proxy URL in the same country (US).
 * this is only required if the "gcr=[countrycode]" flag is set in the googlevideo-url...
 * @returns The rewitten url (if a proxy is required)
 */
function unlockGoogleVideo(url) {
    if (config.VIDEO_PROXY_SERVER_HOST && isGoogleVideoUrl(url)) {
        if (isGoogleVideoUnlockRequired(url, playerUnlocker.getLastProxiedGoogleVideoId())) {
            return proxy.getGoogleVideoUrl(url);
        }
    }
}

/**
 * Adds `contentCheckOk` and `racyCheckOk` to the given json data (if the data contains a video id)
 * @returns {string} The modified json
 */
function setContentCheckOk(bodyJson) {
    try {
        const parsedBody = JSON.parse(bodyJson);
        if (parsedBody.videoId) {
            parsedBody.contentCheckOk = true;
            parsedBody.racyCheckOk = true;
            return JSON.stringify(parsedBody);
        }
    } catch {}
    return bodyJson;
}
