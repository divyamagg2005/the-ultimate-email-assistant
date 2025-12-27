class MailMindBackground {
    constructor() {
        // ENHANCED: In-flight de-duplication and response caching
        this.inFlightRequests = new Map(); // key: hash(prompt) -> Promise<string>
        this.responseCache = new Map();    // key: hash(prompt) -> { text, ts }
        this.cacheTTLms = 15 * 60 * 1000;  // 15 minutes (increased from 10)
        
        // CRITICAL: Rate limiting for free tier
        this.perMinuteTimestamps = [];
        this.perMinuteLimit = 14; // Conservative limit (Gemini free tier: 15 RPM)
        this.perDayCount = 0;
        this.perDayLimit = 1400; // Conservative daily limit (free tier: 1500/day)
        this.dailyResetTime = this.getNextMidnight();
        
        // ENHANCED: Retry configuration
        this.retryDelays = [2000, 4000, 8000]; // Exponential backoff (reduced retries)
        this.maxRetries = 3; // Max 3 retries per request
        
        this.init();
    }

    init() {
        this.setupInstallListener();
        this.setupTabUpdateListener();
        this.setupMessageListener();
        this.setupDailyReset();
        this.loadDailyCount(); // Load existing count on startup
        console.log('MailMind background script initialized with optimized rate limiting');
    }

    // ===== DAILY QUOTA MANAGEMENT =====
    
    getNextMidnight() {
        const now = new Date();
        const tomorrow = new Date(now);
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(0, 0, 0, 0);
        return tomorrow.getTime();
    }

    setupDailyReset() {
        // Check every hour if we need to reset daily count
        setInterval(() => {
            const now = Date.now();
            if (now >= this.dailyResetTime) {
                console.log('MailMind[BG]: Daily quota reset');
                this.perDayCount = 0;
                this.dailyResetTime = this.getNextMidnight();
                chrome.storage.local.set({ 
                    dailyApiCount: 0, 
                    lastResetDate: new Date().toDateString() 
                });
            }
        }, 60 * 60 * 1000); // Check every hour
    }

    async loadDailyCount() {
        try {
            const result = await chrome.storage.local.get(['dailyApiCount', 'lastResetDate']);
            const today = new Date().toDateString();
            
            if (result.lastResetDate === today) {
                this.perDayCount = result.dailyApiCount || 0;
            } else {
                // New day, reset
                this.perDayCount = 0;
                await chrome.storage.local.set({ 
                    dailyApiCount: 0, 
                    lastResetDate: today 
                });
            }
            console.log('MailMind[BG]: Loaded daily count:', this.perDayCount);
        } catch (error) {
            console.error('MailMind[BG]: Error loading daily count:', error);
            this.perDayCount = 0;
        }
    }

    async incrementDailyCount() {
        this.perDayCount++;
        try {
            await chrome.storage.local.set({ dailyApiCount: this.perDayCount });
        } catch (error) {
            console.error('MailMind[BG]: Error saving daily count:', error);
        }
    }

    // ===== ENHANCED RATE LIMITING =====
    
    async acquireRateSlot() {
        const now = Date.now();
        
        // Check daily limit first
        if (this.perDayCount >= this.perDayLimit) {
            const hoursUntilReset = Math.ceil((this.dailyResetTime - now) / (60 * 60 * 1000));
            throw new Error(`Daily API limit reached (${this.perDayLimit} requests). Resets in ${hoursUntilReset} hours.`);
        }
        
        // Clean timestamps older than 60 seconds
        this.perMinuteTimestamps = this.perMinuteTimestamps.filter(ts => now - ts < 60000);
        
        const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
        
        // Wait if per-minute limit reached
        while (this.perMinuteTimestamps.length >= this.perMinuteLimit) {
            const oldest = this.perMinuteTimestamps[0];
            const msLeft = 60000 - (Date.now() - oldest);
            const waitTime = Math.max(msLeft + 100, 500); // Add buffer
            
            console.log(`MailMind[BG]: Rate limit reached, waiting ${waitTime}ms`);
            await wait(waitTime);
            
            // Clean again after wait
            const now2 = Date.now();
            this.perMinuteTimestamps = this.perMinuteTimestamps.filter(ts => now2 - ts < 60000);
        }
        
        // Record this request
        this.perMinuteTimestamps.push(Date.now());
        await this.incrementDailyCount();
    }

    // ===== INSTALLATION & SETUP =====

    setupInstallListener() {
        chrome.runtime.onInstalled.addListener((details) => {
            if (details.reason === 'install') {
                this.handleFirstInstall();
            } else if (details.reason === 'update') {
                this.handleUpdate(details.previousVersion);
            }
        });
    }

    async handleFirstInstall() {
        console.log('MailMind extension installed');
        
        // Set default settings
        await chrome.storage.local.set({
            firstRun: true,
            replyTone: 'professional',
            summaryLength: 'short',
            autoInjectReplies: true,
            preferredModel: 'gemini-2.5-flash', // Use latest flash model
            dailyApiCount: 0,
            lastResetDate: new Date().toDateString()
        });

        this.showWelcomeNotification();
    }

    async handleUpdate(previousVersion) {
        console.log(`MailMind updated from ${previousVersion}`);
        
        // Ensure daily tracking exists
        const result = await chrome.storage.local.get(['dailyApiCount', 'lastResetDate']);
        if (!result.dailyApiCount || !result.lastResetDate) {
            await chrome.storage.local.set({
                dailyApiCount: 0,
                lastResetDate: new Date().toDateString()
            });
        }
    }

    showWelcomeNotification() {
        if (chrome.notifications) {
            chrome.notifications.create({
                type: 'basic',
                iconUrl: 'icons/icon48.png',
                title: 'MailMind Extension Installed',
                message: 'Click the extension icon to set up your Gemini API key and start summarizing emails!'
            });
        }
    }

    setupTabUpdateListener() {
        chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
            if (changeInfo.status === 'complete' && 
                tab.url && 
                tab.url.includes('mail.google.com')) {
                this.handleGmailTabReady(tabId);
            }
        });
    }

    async handleGmailTabReady(tabId) {
        try {
            await chrome.scripting.executeScript({
                target: { tabId: tabId },
                files: ['content.js']
            });
        } catch (error) {
            console.log('Content script injection skipped:', error.message);
        }
    }

    // ===== MESSAGE HANDLING =====

    setupMessageListener() {
        chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
            try {
                console.log('MailMind[BG]: onMessage action=', request?.action);
            } catch {}
            
            switch (request.action) {
                case 'getApiKey':
                    this.handleGetApiKey(sendResponse);
                    return true;
                
                case 'saveApiKey':
                    this.handleSaveApiKey(request.apiKey, sendResponse);
                    return true;
                
                case 'testApiConnection':
                    this.handleTestApiConnection(request.apiKey, sendResponse);
                    return true;
                
                case 'updateSettings':
                    this.handleUpdateSettings(request.settings, sendResponse);
                    return true;
                
                case 'getSettings':
                    this.handleGetSettings(sendResponse);
                    return true;
                
                case 'generateContent':
                    try { 
                        console.log('MailMind[BG]: generateContent received; promptLen=', 
                            (request?.prompt || '').length, 'maxTokens=', request?.maxTokens); 
                    } catch {}
                    this.handleGenerateContent(request.prompt, request.maxTokens, request.model, sendResponse);
                    return true;

                case 'geminiGenerate':
                    this.handleGeminiGenerate(request.prompt, request.maxTokens, sendResponse);
                    return true;
                
                case 'getQuotaUsage':
                    this.handleGetQuotaUsage(sendResponse);
                    return true;
                
                default:
                    console.log('Unknown action:', request.action);
            }
        });
    }

    // ===== ENHANCED API GENERATION WITH RETRY LOGIC =====

    async handleGenerateContent(prompt, maxTokens, modelOverride, sendResponse) {
        try {
            const result = await chrome.storage.local.get(['geminiApiKey', 'preferredModel']);
            const apiKey = result.geminiApiKey;
            
            if (!apiKey) {
                sendResponse({ success: false, error: 'API Key not set. Please configure your Gemini API key in extension settings.' });
                return;
            }

            // Compute hash for caching
            const hash = await this.computeSHA256Hex(String(prompt || ''));
            
            // Check cache first
            const cached = this.responseCache.get(hash);
            if (cached && (Date.now() - cached.ts) < this.cacheTTLms) {
                try { console.log('MailMind[BG]: Cache hit'); } catch {}
                sendResponse({ success: true, text: cached.text });
                return;
            }
            
            // Check in-flight requests
            if (this.inFlightRequests.has(hash)) {
                try { console.log('MailMind[BG]: In-flight reuse'); } catch {}
                this.inFlightRequests.get(hash)
                    .then(text => sendResponse({ success: true, text }))
                    .catch(err => sendResponse({ success: false, error: err?.message || String(err) }));
                return;
            }

            // Main generation logic with retry
            const mainPromise = this.generateWithRetry(apiKey, prompt, maxTokens, modelOverride || result.preferredModel);
            
            // Track in-flight request
            this.inFlightRequests.set(hash, mainPromise);
            
            mainPromise
                .then(text => {
                    this.inFlightRequests.delete(hash);
                    
                    // Cache the response
                    this.responseCache.set(hash, { text, ts: Date.now() });
                    
                    // Limit cache size
                    if (this.responseCache.size > 150) {
                        const [firstKey] = this.responseCache.keys();
                        this.responseCache.delete(firstKey);
                    }
                    
                    sendResponse({ success: true, text });
                })
                .catch(err => {
                    this.inFlightRequests.delete(hash);
                    console.error('MailMind[BG]: Generation failed:', err?.message || err);
                    sendResponse({ success: false, error: err?.message || String(err) });
                });
                
        } catch (error) {
            console.error('MailMind[BG]: handleGenerateContent error:', error);
            sendResponse({ success: false, error: error.message });
        }
    }

    async generateWithRetry(apiKey, prompt, maxTokens, preferredModel) {
        const model = preferredModel || 'gemini-2.5-flash';
        let lastError = null;
        
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            try {
                // Wait for rate limit clearance
                await this.acquireRateSlot();
                
                console.log(`MailMind[BG]: Attempt ${attempt + 1}/${this.maxRetries + 1} with model: ${model}`);
                
                const response = await fetch(
                    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            contents: [{ parts: [{ text: prompt }] }],
                            generationConfig: {
                                temperature: 0.7,
                                topK: 40,
                                topP: 0.8,
                                maxOutputTokens: maxTokens || 200
                            },
                            safetySettings: [
                                {
                                    category: "HARM_CATEGORY_HARASSMENT",
                                    threshold: "BLOCK_MEDIUM_AND_ABOVE"
                                },
                                {
                                    category: "HARM_CATEGORY_HATE_SPEECH",
                                    threshold: "BLOCK_MEDIUM_AND_ABOVE"
                                },
                                {
                                    category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
                                    threshold: "BLOCK_MEDIUM_AND_ABOVE"
                                },
                                {
                                    category: "HARM_CATEGORY_DANGEROUS_CONTENT",
                                    threshold: "BLOCK_MEDIUM_AND_ABOVE"
                                }
                            ]
                        })
                    }
                );

                const data = await response.json().catch(() => ({}));
                
                // Handle specific error codes
                if (!response.ok) {
                    const status = response.status;
                    const errorMsg = data?.error?.message || `API error: ${status}`;
                    
                    // Don't retry on certain errors
                    if (status === 400 || status === 403 || status === 404) {
                        throw new Error(errorMsg);
                    }
                    
                    // Retry on rate limits and server errors
                    if (status === 429 || status === 503 || status === 500) {
                        lastError = new Error(errorMsg);
                        
                        if (attempt < this.maxRetries) {
                            const delay = this.retryDelays[Math.min(attempt, this.retryDelays.length - 1)];
                            console.log(`MailMind[BG]: Retrying after ${delay}ms due to ${status}`);
                            await new Promise(resolve => setTimeout(resolve, delay));
                            continue;
                        }
                    }
                    
                    throw new Error(errorMsg);
                }

                // Extract text from response
                const candidate = data?.candidates?.[0];
                
                if (!candidate) {
                    throw new Error('No candidates in response');
                }
                
                // Check for blocked content
                if (candidate.finishReason === 'SAFETY') {
                    throw new Error('Content blocked by safety filters');
                }
                
                let text = candidate?.content?.parts
                    ?.map(p => p?.text)
                    .filter(Boolean)
                    .join('')
                    .trim();

                if (!text) {
                    text = (candidate?.text || data?.output_text || data?.text || '').trim();
                }

                if (!text) {
                    throw new Error('No content generated');
                }

                console.log(`MailMind[BG]: Success! Generated ${text.length} characters`);
                return text;
                
            } catch (error) {
                lastError = error;
                
                // Don't retry on non-retryable errors
                const errorMsg = error?.message || String(error);
                if (!errorMsg.includes('429') && 
                    !errorMsg.includes('503') && 
                    !errorMsg.includes('500') &&
                    !errorMsg.includes('timeout') &&
                    !errorMsg.includes('network')) {
                    throw error;
                }
                
                // Last attempt failed
                if (attempt >= this.maxRetries) {
                    throw lastError;
                }
                
                // Retry with exponential backoff
                const delay = this.retryDelays[Math.min(attempt, this.retryDelays.length - 1)];
                console.log(`MailMind[BG]: Retrying after ${delay}ms (attempt ${attempt + 1}/${this.maxRetries})`);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
        
        throw lastError || new Error('Failed to generate content after retries');
    }

    // ===== LEGACY GEMINI GENERATE (for compatibility) =====

    async handleGeminiGenerate(prompt, maxTokens, sendResponse) {
        try {
            const result = await chrome.storage.local.get(['geminiApiKey', 'preferredModel']);
            const apiKey = result.geminiApiKey;
            
            if (!apiKey) {
                sendResponse({ error: 'Missing API key' });
                return;
            }

            const model = result.preferredModel || 'gemini-2.5-flash';
            
            await this.acquireRateSlot();

            const response = await fetch(
                `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        generationConfig: {
                            temperature: 0.7,
                            topK: 40,
                            topP: 0.8,
                            maxOutputTokens: maxTokens || 200,
                        }
                    })
                }
            );

            const data = await response.json();

            if (!response.ok) {
                const errorMessage = data.error?.message || `API error: ${response.status}`;
                sendResponse({ error: errorMessage, raw: data });
                return;
            }

            const candidate = data.candidates?.[0];
            let generatedText = candidate?.content?.parts
                ?.map(p => p?.text)
                .filter(Boolean)
                .join('')
                .trim();

            if (!generatedText) {
                generatedText = (candidate?.text || data?.output_text || data?.text || '').trim();
            }

            if (!generatedText) {
                const finishReason = candidate?.finishReason;
                const blockReason = data?.promptFeedback?.blockReason;
                sendResponse({ 
                    error: `No content generated${(finishReason || blockReason) ? 
                        ` (finishReason: ${finishReason || 'n/a'}, blockReason: ${blockReason || 'n/a'})` : ''}`, 
                    raw: data 
                });
                return;
            }

            sendResponse({ text: generatedText });
        } catch (error) {
            sendResponse({ error: error.message });
        }
    }

    // ===== UTILITY METHODS =====

    async computeSHA256Hex(input) {
        try {
            const enc = new TextEncoder();
            const data = enc.encode(input || '');
            const hash = await crypto.subtle.digest('SHA-256', data);
            const bytes = new Uint8Array(hash);
            let hex = '';
            for (let i = 0; i < bytes.length; i++) {
                hex += bytes[i].toString(16).padStart(2, '0');
            }
            return hex;
        } catch (e) {
            // Fallback simple hash
            let h = 0, i, chr;
            for (i = 0; i < input.length; i++) {
                chr = input.charCodeAt(i);
                h = ((h << 5) - h) + chr;
                h |= 0;
            }
            return String(h);
        }
    }

    async handleGetApiKey(sendResponse) {
        try {
            const result = await chrome.storage.local.get(['geminiApiKey']);
            sendResponse({ apiKey: result.geminiApiKey || null });
        } catch (error) {
            sendResponse({ error: error.message });
        }
    }

    async handleSaveApiKey(apiKey, sendResponse) {
        try {
            await chrome.storage.local.set({ geminiApiKey: apiKey });
            sendResponse({ success: true });
        } catch (error) {
            sendResponse({ error: error.message });
        }
    }

    async handleTestApiConnection(apiKey, sendResponse) {
        try {
            const pref = await chrome.storage.local.get(['preferredModel']);
            const model = pref?.preferredModel || 'gemini-2.5-flash';
            
            const response = await fetch(
                `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: 'Test connection' }] }],
                        generationConfig: { maxOutputTokens: 10 }
                    })
                }
            );
            
            sendResponse({ isValid: response.ok });
        } catch (error) {
            sendResponse({ isValid: false, error: error.message });
        }
    }

    async handleUpdateSettings(settings, sendResponse) {
        try {
            await chrome.storage.local.set(settings);
            sendResponse({ success: true });
        } catch (error) {
            sendResponse({ error: error.message });
        }
    }

    async handleGetSettings(sendResponse) {
        try {
            const defaultSettings = {
                replyTone: 'professional',
                summaryLength: 'short',
                autoInjectReplies: true,
                maxEmailsToSummarize: 10,
                preferredModel: 'gemini-2.5-flash'
            };
            
            const result = await chrome.storage.local.get(Object.keys(defaultSettings));
            
            // Merge with defaults
            const settings = { ...defaultSettings, ...result };
            
            sendResponse({ settings });
        } catch (error) {
            sendResponse({ error: error.message });
        }
    }

    async handleGetQuotaUsage(sendResponse) {
        try {
            const usage = {
                perMinuteUsed: this.perMinuteTimestamps.length,
                perMinuteLimit: this.perMinuteLimit,
                perDayUsed: this.perDayCount,
                perDayLimit: this.perDayLimit,
                resetTime: this.dailyResetTime,
                hoursUntilReset: Math.ceil((this.dailyResetTime - Date.now()) / (60 * 60 * 1000))
            };
            sendResponse({ usage });
        } catch (error) {
            sendResponse({ error: error.message });
        }
    }

    async isGmailTabActive() {
        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            return tab && tab.url && tab.url.includes('mail.google.com');
        } catch (error) {
            return false;
        }
    }

    async updateBadge(text = '', color = '#4299e1') {
        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            if (tab) {
                await chrome.action.setBadgeText({ text, tabId: tab.id });
                await chrome.action.setBadgeBackgroundColor({ color, tabId: tab.id });
            }
        } catch (error) {
            console.error('Error updating badge:', error);
        }
    }

    async showErrorNotification(title, message) {
        try {
            if (chrome.notifications) {
                await chrome.notifications.create({
                    type: 'basic',
                    iconUrl: 'icons/icon48.png',
                    title: title,
                    message: message
                });
            }
        } catch (error) {
            console.error('Error showing notification:', error);
        }
    }
}

// Initialize the background script
new MailMindBackground();