// === 設定 ===
const CONFIG = {
    LOCATION_TIMEOUT: 20000,
    RECONNECT_BASE_DELAY: 1000,
    RECONNECT_MULTIPLIER: 1.5,
    RECONNECT_MAX_DELAY: 30000,
    CONNECTION_CHECK_INTERVAL: 10000,
    BACKGROUND_UPDATE_INTERVAL: 15000,
    BACKGROUND_KEEPALIVE_INTERVAL: 20000,
    PARTICIPANTS_UPDATE: 2000,
    MAX_TIME_WITHOUT_UPDATE: 60000,
    POSITION_CACHE_DURATION: 7 * 24 * 60 * 60 * 1000, // 7日間
    MOVEMENT_THRESHOLD: 3, // 移動検知閾値（メートル）
    MIN_TIME_BETWEEN_UPDATES: 5000,
    HIGH_ACCURACY_THRESHOLD: 50,
    LOCATION_UPDATE_INTERVAL: 2000,
    MOVEMENT_THRESHOLD_FOR_STAY: 15, // 滞在時間計算用
    CLUSTERING_DISTANCE: 30, // 少し狭めて密集感を高める
    CLUSTER_OFFSET_RADIUS: 33, // 少し広げて見栄えよく
};

// === ストレージキー ===
const STORAGE_KEYS = {
    SESSION_STATE: `locationSharing_${window.djangoData.sessionId}`,
    STAY_TIME_TRACKER: 'stay_time_tracker'
};

// === 状態管理クラス ===
class LocationSharingState {
    constructor() {
        // 基本状態
        this.isSharing = false;
        this.participantId = null;
        this.sessionExpired = false;
        this.userInteracted = false;
        this.autoFitEnabled = true;
        this.isInBackground = false;
        this.followingParticipantId = null;
        this.isLeaving = false; // ★ 新規追加：退出中フラグ
        
        // 位置情報
        this.lastKnownPosition = null;
        this.lastSentPosition = null;
        this.lastSentTime = 0;
        
        // 接続状態
        this.reconnectAttempts = 0;
        this.backgroundReconnectAttempts = 0;
        this.lastSuccessfulConnection = null;
        this.isReconnecting = false;
        
        // データ
        this.participantsData = [];
        this.participantOrder = [];
        this.participantColors = {};
        this.previousParticipantsState = new Map();
        
        // セッション情報
        this.sessionId = window.djangoData.sessionId;
        this.expiresAt = new Date(window.djangoData.expiresAt);
        
        this.load();
    }
    
    save() {
        try {
            const stateToSave = {
                isSharing: this.isSharing,
                participantName: this.getParticipantName(),
                lastPosition: this.lastKnownPosition ? {
                    latitude: this.lastKnownPosition.coords.latitude,
                    longitude: this.lastKnownPosition.coords.longitude,
                    accuracy: this.lastKnownPosition.coords.accuracy,
                    timestamp: Date.now()
                } : null,
                savedAt: Date.now(),
                // ★ 追加：参加者管理データも保存
                participantOrder: this.participantOrder || [],
                participantColors: this.participantColors || {},
                followingParticipantId: this.followingParticipantId || null,
                followingGroup: this.followingGroup || null
            };
            
            localStorage.setItem(STORAGE_KEYS.SESSION_STATE, JSON.stringify(stateToSave));
            console.log('状態を保存しました');
        } catch (error) {
            console.warn('状態保存に失敗:', error);
        }
    }
    
    load() {
    try {
        const savedState = localStorage.getItem(STORAGE_KEYS.SESSION_STATE);
        if (!savedState) return;

        const state = JSON.parse(savedState);
        
        // ★ 追加：参加者管理データを復元
        if (state.participantOrder) {
            this.participantOrder = state.participantOrder;
        }
        if (state.participantColors) {
            this.participantColors = state.participantColors;
        }
        if (state.followingParticipantId) {
            this.followingParticipantId = state.followingParticipantId;
        }
        if (state.followingGroup) {
            this.followingGroup = state.followingGroup;
        }
        
        console.log('保存状態を読み込みました（参加者管理データ含む）:', state);
        return state;
    } catch (error) {
        console.warn('状態読み込みに失敗:', error);
        this.clear();
    }
}
    
    clear() {
        try {
            localStorage.removeItem(STORAGE_KEYS.SESSION_STATE);
            localStorage.removeItem(STORAGE_KEYS.STAY_TIME_TRACKER);
        } catch (error) {
            console.warn('状態クリアに失敗:', error);
        }
    }
    
    getParticipantName() {
        return ui.elements.participantName?.value || '';
    }
}

// === UI管理クラス ===
class UIManager {
    constructor() {
        this.elements = {};
        this.eventListeners = [];
        this.lastNotificationTime = {};
        this.lastWebSocketStatus = null;
        this.statusChangeTimeout = null;
        this.currentParticipantsHtml = '';
        
        this.initElements();
    }
    
    initElements() {
        this.elements = {
            wsStatus: document.getElementById('websocket-status'),
            locationStatus: document.getElementById('location-status'),
            visibilityStatus: document.getElementById('visibility-status'),
            participantsList: document.getElementById('participants-list'),
            countdown: document.getElementById('countdown'),
            participantName: document.getElementById('participant-name'),
            toggleSharing: document.getElementById('toggle-sharing'),
            sessionStatus: document.getElementById('session-status'),
            lastCommunication: document.getElementById('last-communication')
        };
    }
    
    updateStatus(type, status, message) {
        const element = this.elements[type + 'Status'];
        if (!element) return;

        switch (type) {
            case 'ws':
                this.updateWebSocketStatus(element, status, message);
                break;
            case 'location':
            case 'visibility':
                element.textContent = message;
                element.className = `status-${status}`;
                break;
        }
    }
    
    updateWebSocketStatus(element, status, message) {
        if (this.statusChangeTimeout) {
            clearTimeout(this.statusChangeTimeout);
        }
        
        if (this.lastWebSocketStatus === status) return;
        
        this.statusChangeTimeout = setTimeout(() => {
            this.lastWebSocketStatus = status;
            
            const statusConfig = {
                connected: { class: 'bg-success', indicator: 'connection-good' },
                reconnecting: { class: 'bg-warning', indicator: 'connection-poor' },
                error: { class: 'bg-danger', indicator: 'connection-bad' },
                disconnected: { class: 'bg-danger', indicator: 'connection-bad' }
            };
            
            const config = statusConfig[status] || { class: 'bg-secondary', indicator: '' };
            
            element.innerHTML = `
                <span class="connection-indicator ${config.indicator}"></span>
                <span class="badge ${config.class}">${message}</span>
            `;
            this.statusChangeTimeout = null;
        }, 1000);
    }
    
    showNotification(message, type = 'info', icon = null, preventDuplicates = true) {
        if (preventDuplicates) {
            const now = Date.now();
            const lastTime = this.lastNotificationTime[message] || 0;
            if (now - lastTime < 5000) return;
            this.lastNotificationTime[message] = now;
        }
        
        const alertDiv = this.createNotificationElement(message, type, icon);
        this.positionNotification(alertDiv);
        document.body.appendChild(alertDiv);
        
        setTimeout(() => this.removeNotification(alertDiv), 5000);
    }
    
    createNotificationElement(message, type, icon) {
        const alertDiv = document.createElement('div');
        alertDiv.className = `alert alert-${type} alert-dismissible fade show realtime-notification`;
        
        if (icon) {
            const iconElement = document.createElement('i');
            iconElement.className = `${icon} me-2`;
            alertDiv.appendChild(iconElement);
        }
        
        const messageSpan = document.createElement('span');
        messageSpan.textContent = message;
        alertDiv.appendChild(messageSpan);
        
        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.className = 'btn-close';
        closeButton.setAttribute('data-bs-dismiss', 'alert');
        alertDiv.appendChild(closeButton);
        
        return alertDiv;
    }
    
    positionNotification(alertDiv) {
        const existingNotifications = document.querySelectorAll('.realtime-notification');
        existingNotifications.forEach((notification) => {
            const currentTop = parseInt(notification.style.top) || 20;
            notification.style.top = (currentTop + 80) + 'px';
        });
        
        Object.assign(alertDiv.style, {
            position: 'fixed',
            top: '20px',
            right: '20px',
            zIndex: '9999',
            minWidth: '300px',
            maxWidth: '400px'
        });
    }
    
    removeNotification(alertDiv) {
        if (alertDiv.parentNode) {
            alertDiv.remove();
            const remainingNotifications = document.querySelectorAll('.realtime-notification');
            remainingNotifications.forEach((notification) => {
                const currentTop = parseInt(notification.style.top) || 100;
                if (currentTop > 20) {
                    notification.style.top = (currentTop - 80) + 'px';
                }
            });
        }
    }
    
    updateSharingButton() {
        if (!this.elements.toggleSharing) return;
        
        if (state.isSharing) {
            this.elements.toggleSharing.innerHTML = '<i class="fas fa-pause"></i> 共有停止';
            this.elements.toggleSharing.className = 'btn btn-warning';
        } else {
            this.elements.toggleSharing.innerHTML = '<i class="fas fa-play"></i> 共有開始';
            this.elements.toggleSharing.className = 'btn btn-success';
        }
    }
    
    updateCountdown() {
        if (!this.elements.countdown) return;
        
        const now = new Date();
        const timeLeft = state.expiresAt - now;
        
        if (timeLeft <= 0) {
            this.elements.countdown.textContent = '期限切れ';
            sessionManager.handleExpired();
            return;
        }
        
        const hours = Math.floor(timeLeft / (1000 * 60 * 60));
        const minutes = Math.floor((timeLeft % (1000 * 60 * 60)) / (1000 * 60));
        const seconds = Math.floor((timeLeft % (1000 * 60)) / 1000);
        
        this.elements.countdown.textContent = 
            `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
    
    addEventListener(element, event, handler, options = {}) {
        if (element) {
            element.addEventListener(event, handler, options);
            this.eventListeners.push({ element, event, handler, options });
        }
    }
    
    cleanup() {
        this.eventListeners.forEach(({ element, event, handler, options }) => {
            if (element && element.removeEventListener) {
                element.removeEventListener(event, handler, options);
            }
        });
        this.eventListeners = [];
    }
}

// === WebSocket管理クラス ===
class WebSocketManager {
    constructor() {
        this.websocket = null;
        this.connectionInterval = null;
        this.backgroundKeepAliveInterval = null;
    }
    
    init() {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/ws/location/${state.sessionId}/`;
        
        if (this.websocket) {
            this.websocket.onclose = null;
            this.websocket.close();
            this.websocket = null;
        }
        
        if (!state.isReconnecting) {
            state.isReconnecting = true;
            ui.updateStatus('ws', 'reconnecting', '接続中...');
        }
        
        try {
            this.websocket = new WebSocket(wsUrl);
            this.setupEventHandlers();
        } catch (error) {
            console.error('WebSocket初期化エラー:', error);
            ui.updateStatus('ws', 'error', 'エラー');
            state.isReconnecting = false;
        }
    }
    
    setupEventHandlers() {
        this.websocket.onopen = (event) => this.handleOpen(event);
        this.websocket.onmessage = (event) => this.handleMessage(event);
        this.websocket.onclose = (event) => this.handleClose(event);
        this.websocket.onerror = (error) => this.handleError(error);
    }
    
    handleOpen(event) {
        console.log('WebSocket接続確立');
        state.reconnectAttempts = 0;
        state.backgroundReconnectAttempts = 0;
        state.isReconnecting = false;
        state.lastSuccessfulConnection = Date.now();
        
        ui.updateStatus('ws', 'connected', '接続中');
        this.startConnectionManagement();
        
        this.sendJoinMessage();
        
        if (state.isInBackground) {
            this.startBackgroundKeepAlive();
        }
    }
    
    handleMessage(event) {
        try {
            const data = JSON.parse(event.data);
            messageHandler.handle(data);
            state.lastSuccessfulConnection = Date.now();
        } catch (error) {
            console.error('メッセージ解析エラー:', error);
        }
    }
    
    // === WebSocket管理クラス - handleClose メソッドの修正 ===
handleClose(event) {
    console.log('WebSocket接続切断:', event.code, event.reason);
    this.stopConnectionManagement();
    this.stopBackgroundKeepAlive();
    state.isReconnecting = false;
    
    // ★ 修正：退出中またはセッション期限切れの場合は再接続しない
    if (state.isLeaving || state.sessionExpired) {
        console.log('退出中またはセッション期限切れのため再接続をスキップ');
        ui.updateStatus('ws', 'disconnected', '切断');
        return;
    }
    
    // ページ閉じによる正常終了の場合
    if (event.code === 1000 && (event.reason === 'page_unload' || event.reason === 'user_leave' || backgroundManager.isPageUnloading)) {
        console.log('ページアンロードまたはユーザー退出による正常終了');
        ui.updateStatus('ws', 'disconnected', '切断');
        return;
    }
    
    // その他の切断の場合は再接続を試行
    this.handleReconnect();
}
    
    handleError(error) {
        console.error('WebSocketエラー:', error);
        state.isReconnecting = false;
        
        if (!state.isInBackground) {
            setTimeout(() => {
                if (!this.websocket || this.websocket.readyState !== WebSocket.OPEN) {
                    ui.updateStatus('ws', 'error', 'エラー');
                }
            }, 1000);
        }
    }
    
    handleReconnect() {
        if (state.sessionExpired) return;
        
        const maxAttempts = state.isInBackground ? 50 : 10;
        const currentAttempts = state.isInBackground ? 
            state.backgroundReconnectAttempts : state.reconnectAttempts;
        
        if (currentAttempts < maxAttempts) {
            if (state.isInBackground) {
                state.backgroundReconnectAttempts++;
            } else {
                state.reconnectAttempts++;
            }
            
            const baseDelay = state.isInBackground ? 3000 : CONFIG.RECONNECT_BASE_DELAY;
            const delay = Math.min(
                baseDelay * Math.pow(1.2, currentAttempts),
                state.isInBackground ? 15000 : CONFIG.RECONNECT_MAX_DELAY
            );
            
            setTimeout(() => this.init(), delay);
        }
    }
    
    send(data) {
        if (this.websocket && this.websocket.readyState === WebSocket.OPEN) {
            try {
                this.websocket.send(JSON.stringify(data));
                return true;
            } catch (error) {
                console.error('メッセージ送信エラー:', error);
                return false;
            }
        }
        return false;
    }
    
    // === WebSocket管理クラス - sendJoinMessage メソッドの修正 ===
sendJoinMessage() {
    const joinMessage = {
        type: 'join',
        participant_id: state.participantId || window.djangoData.participantId,
        participant_name: state.getParticipantName(),
        is_sharing: state.isSharing,
        has_cached_position: !!state.lastKnownPosition,
        initial_status: state.isSharing ? 'sharing' : 'waiting',
        is_background: state.isInBackground,
        is_mobile: this.isMobileDevice(),
        request_existing_check: true,
        page_returning: backgroundManager?.isPageUnloading === false, // ページ復帰時
        immediate_online: !state.isInBackground, // 即座オンライン要求フラグ追加
        priority_connection: !state.isInBackground // 優先接続フラグ追加
    };
    
    console.log('参加メッセージを送信:', joinMessage);
    this.send(joinMessage);
}
    
    startConnectionManagement() {
        if (this.connectionInterval) clearInterval(this.connectionInterval);
        
        this.connectionInterval = setInterval(() => {
            if (!this.websocket || this.websocket.readyState !== WebSocket.OPEN) {
                if (!state.isReconnecting) {
                    console.warn('WebSocket接続が無効 - 再接続試行');
                    this.init();
                }
                return;
            }

            const pingData = {
                type: 'ping',
                participant_id: state.participantId,
                timestamp: Date.now(),
                is_sharing: state.isSharing,
                has_position: !!state.lastKnownPosition,
                is_background: state.isInBackground,
                is_mobile: this.isMobileDevice()
            };
            
            this.send(pingData);
        }, state.isInBackground ? CONFIG.BACKGROUND_KEEPALIVE_INTERVAL : CONFIG.CONNECTION_CHECK_INTERVAL);
    }
    
    stopConnectionManagement() {
        if (this.connectionInterval) {
            clearInterval(this.connectionInterval);
            this.connectionInterval = null;
        }
    }
    
    startBackgroundKeepAlive() {
        if (this.backgroundKeepAliveInterval) {
            clearInterval(this.backgroundKeepAliveInterval);
        }
        
        const keepAliveInterval = this.isMobileDevice() ? 30000 : 20000;
        
        this.backgroundKeepAliveInterval = setInterval(() => {
            if (state.isInBackground && this.websocket && this.websocket.readyState === WebSocket.OPEN) {
                const pingData = {
                    type: 'ping',
                    participant_id: state.participantId,
                    timestamp: Date.now(),
                    is_sharing: state.isSharing,
                    has_position: !!state.lastKnownPosition,
                    is_background: true,
                    is_mobile: this.isMobileDevice(),
                    keep_alive: true,
                    maintain_background: true
                };
                
                this.send(pingData);
            }
        }, keepAliveInterval);
    }
    
    stopBackgroundKeepAlive() {
        if (this.backgroundKeepAliveInterval) {
            clearInterval(this.backgroundKeepAliveInterval);
            this.backgroundKeepAliveInterval = null;
        }
    }
    
    isMobileDevice() {
        return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
    }
}

// === メッセージハンドラークラス ===
class MessageHandler {
    handle(data) {
        switch (data.type) {
            case 'location_update':
                this.handleLocationUpdate(data);
                break;
            case 'background_status_change':
                this.handleBackgroundStatusChange(data);
                break;
            case 'notification':
                this.handleNotification(data);
                break;
            case 'session_expired':
                sessionManager.handleExpired();
                break;
            case 'error':
                this.handleError(data);
                break;
            case 'pong':
                this.handlePong(data);
                break;
            case 'participant_confirmed':
                this.handleParticipantConfirmed(data);
                break;
            case 'name_update_response': // 新規追加
                this.handleNameUpdateResponse(data);
                break;
            case 'duplicate_cleanup_response':
                this.handleDuplicateCleanupResponse(data);
                break;
        }
            // チャット関連の処理を追加
        if (data.type === 'chat_message') {
            this.handleChatMessage(data);
        } else if (data.type === 'chat_history') {
            this.handleChatHistory(data);
        } else if (data.type === 'user_typing') {
            this.handleUserTyping(data);
        } else if (data.type === 'user_stop_typing') {
            this.handleUserStopTyping(data);
        }
    }

    handleChatMessage(data) {
    if (window.chatManager) {
        window.chatManager.handleMessage(data);
    }
}

handleChatHistory(data) {
    if (window.chatManager) {
        window.chatManager.handleMessage(data);
    }
}

handleUserTyping(data) {
    if (window.chatManager) {
        window.chatManager.handleMessage(data);
    }
}

handleUserStopTyping(data) {
    if (window.chatManager) {
        window.chatManager.handleMessage(data);
    }
}

    // === ★ 新規追加：重複削除応答処理 ===
handleDuplicateCleanupResponse(data) {
    if (data.success) {
        console.log(`サーバー側重複削除完了: ${data.removed_count || 0}人`);
        
        // if (data.removed_count > 0) {
        //     ui.showNotification(
        //         `${data.removed_count}人の重複参加者をセッションから削除しました`,
        //         'success',
        //         'fas fa-user-minus'
        //     );
        // }
        
        // 最新の参加者リストを要求
        this.requestLatestParticipantsList();
    } else {
        console.warn('サーバー側重複削除に失敗:', data.error || '不明なエラー');
        
        ui.showNotification(
            '重複参加者の削除処理でエラーが発生しました',
            'warning',
            'fas fa-exclamation-triangle'
        );
    }
}
// === ★ 新規追加：最新参加者リスト要求 ===
requestLatestParticipantsList() {
    if (!wsManager.websocket || wsManager.websocket.readyState !== WebSocket.OPEN) return;
    
    const requestData = {
        type: 'request_participants_update',
        participant_id: state.participantId,
        timestamp: new Date().toISOString(),
        reason: 'duplicate_cleanup'
    };
    
    wsManager.send(requestData);
    console.log('最新参加者リストを要求');
}
    // === 新規追加：名前更新応答の処理 ===
    handleNameUpdateResponse(data) {
        if (data.success) {
            console.log(`名前更新成功: ${data.participant_name}`);
            
            if (ui.elements.participantName) {
                ui.elements.participantName.classList.remove('is-invalid');
                ui.elements.participantName.classList.add('is-valid');
                
                setTimeout(() => {
                    if (ui.elements.participantName) {
                        ui.elements.participantName.classList.remove('is-valid');
                    }
                }, 2000);
            }
            
            // 成功通知
            if (data.show_notification) {
                ui.showNotification(
                    `名前を「${data.participant_name.substring(0, 20)}」に更新しました`, 
                    'success', 
                    'fas fa-user-check'
                );
            }
        } else {
            console.warn(`名前更新失敗: ${data.error || '不明なエラー'}`);
            
            if (ui.elements.participantName) {
                ui.elements.participantName.classList.add('is-invalid');
                eventHandlerManager.showNameDuplicateWarning(
                    ui.elements.participantName, 
                    data.attempted_name || '名前'
                );
            }
            
            // エラー通知
            ui.showNotification(
                data.error || '名前の更新に失敗しました', 
                'error', 
                'fas fa-user-times'
            );
            
            // 元の名前に戻す
            if (data.current_name && ui.elements.participantName) {
                ui.elements.participantName.value = data.current_name;
            }
        }
    }

    
    handleLocationUpdate(data) {
    if (data.locations) {
        console.log('位置情報更新を受信:', data.locations.length, '人');
        
        // ★ 修正：重複処理を先に実行してから状態変化を検出
        const beforeCount = data.locations.length;
        
        // 1. 重複参加者を処理（participantManagerを通じて）
        const processedLocations = participantManager.processLocationsForDuplicates(data.locations);
        
        // 2. 処理後のデータで状態変化を検出
        this.detectStateChanges(processedLocations);
        
        // 3. マーカーと参加者リストを更新
        mapManager.updateMarkers(processedLocations);
        participantManager.updateListAfterProcessing(processedLocations);
        
        // 処理後の参加者数をログ出力
        const afterCount = processedLocations.length;
        if (beforeCount !== afterCount) {
            console.log(`重複処理により参加者数変更: ${beforeCount} → ${afterCount}`);
        }
    }
}
    
    handleBackgroundStatusChange(data) {
    if (data.locations) {
        console.log(`バックグラウンド状態変更を受信`);
        
        // ★ 修正：重複処理を先に実行してから状態変化を検出
        const beforeCount = data.locations.length;
        
        // 1. 重複参加者を処理（participantManagerを通じて）
        const processedLocations = participantManager.processLocationsForDuplicates(data.locations);
        
        // 2. 処理後のデータで状態変化を検出
        this.detectStateChanges(processedLocations);
        
        // 3. マーカーと参加者リストを更新
        mapManager.updateMarkers(processedLocations);
        participantManager.updateListAfterProcessing(processedLocations);
        
        const afterCount = processedLocations.length;
        if (beforeCount !== afterCount) {
            console.log(`重複処理により参加者数変更: ${beforeCount} → ${afterCount}`);
        }
    }
}
    
    handleNotification(data) {
        if (data.exclude_self && data.participant_id === state.participantId) return;
        ui.showNotification(data.message, data.notification_type, data.icon);
    }
    
    handleError(data) {
        if (data.message.includes('期限切れ')) {
            sessionManager.handleExpired();
        }
    }
    
    handlePong(data) {
        if (ui.elements.lastCommunication) {
            ui.elements.lastCommunication.textContent = new Date().toLocaleTimeString() + ' (pong)';
        }
    }
    
    handleParticipantConfirmed(data) {
        if (data.participant_id && data.participant_id !== state.participantId) {
            console.log(`参加者IDを更新: ${state.participantId} → ${data.participant_id}`);
            state.participantId = data.participant_id;
            
            if (data.is_existing && data.participant_name) {
                if (ui.elements.participantName) {
                    ui.elements.participantName.value = data.participant_name;
                }
                ui.showNotification('セッションに復帰しました', 'success', 'fas fa-user-check');
            } else {
                ui.showNotification('セッションに参加しました', 'success', 'fas fa-user-plus');
            }
        }
    }
    
    detectStateChanges(newLocations) {
    // ★ 修正：自分が退出中の場合は状態変化検出をスキップ
    if (state.isLeaving) {
        console.log('退出中のため状態変化検出をスキップ');
        return;
    }
    
    const currentState = new Map();
    
    newLocations.forEach(location => {
        const hasValidLocation = location.latitude !== null && 
                               location.longitude !== null && 
                               location.latitude !== 999.0 && 
                               location.longitude !== 999.0 &&
                               !isNaN(location.latitude) && 
                               !isNaN(location.longitude);
        
        const isSharing = location.status === 'sharing' && hasValidLocation;
        
        currentState.set(location.participant_id, {
            name: location.participant_name || `参加者${location.participant_id.substring(0, 4)}`,
            status: location.status,
            is_sharing: isSharing,
            is_online: location.is_online,
            hasValidLocation: hasValidLocation
        });
    });
    
    // ★ 修正：新規参加者の検出時に重複チェック済みのデータを使用
    currentState.forEach((current, participant_id) => {
        // 自分自身の状態変化は通知しない
        if (participant_id === state.participantId) return;
        
        const previous = state.previousParticipantsState.get(participant_id);
        
        if (!previous) {
            // ★ 修正：新規参加者通知（重複処理後なので安全）
            ui.showNotification(
                `${current.name.substring(0, 30)}が参加しました`,
                'success',
                'fas fa-user-plus',
                true
            );
        } else {
            this.checkStatusChanges(previous, current);
            this.checkOnlineOfflineTransition(previous, current, participant_id);
        }
    });
    
    // 退出者の検出（自分以外のみ通知）
    state.previousParticipantsState.forEach((previous, participant_id) => {
        // 自分自身の退出は通知しない
        if (participant_id === state.participantId) return;
        
        if (!currentState.has(participant_id)) {
            ui.showNotification(
                `${previous.name.substring(0, 30)}が退出しました`,
                'secondary',
                'fas fa-user-minus',
                true
            );
        }
    });
    
    state.previousParticipantsState = new Map(currentState);
}
    // === ★ 新規追加：オンライン/オフライン変化時のマーカー即座更新 ===
checkOnlineOfflineTransition(previous, current, participant_id) {
    // オンライン → オフライン移行
    if (previous.is_online && !current.is_online && current.hasValidLocation) {
        console.log(`参加者 ${participant_id} がオフラインに移行 - マーカーを即座更新`);
        
        // 該当参加者のデータを取得
        const participantData = state.participantsData.find(p => p.participant_id === participant_id);
        if (participantData) {
            // オフライン状態でマーカーを即座更新
            const offlineLocation = {
                ...participantData,
                isOffline: true,
                is_online: false,
                has_shared_before: true // オフライン時は共有履歴ありとして扱う
            };
            
            mapManager.updateSingleMarker(offlineLocation);
            console.log(`オフラインマーカーに即座更新: ${participant_id}`);
        }
    }
    
    // オフライン → オンライン移行
    if (!previous.is_online && current.is_online && current.hasValidLocation) {
        console.log(`参加者 ${participant_id} がオンラインに復帰 - マーカーを即座更新`);
        
        // 該当参加者のデータを取得
        const participantData = state.participantsData.find(p => p.participant_id === participant_id);
        if (participantData) {
            // オンライン状態でマーカーを即座更新
            const onlineLocation = {
                ...participantData,
                isOffline: false,
                is_online: true
            };
            
            mapManager.updateSingleMarker(onlineLocation);
            console.log(`オンラインマーカーに即座更新: ${participant_id}`);
        }
    }
}
    // === MessageHandler クラス - checkStatusChanges メソッドの修正 ===
checkStatusChanges(previous, current) {
    if (!previous.is_sharing && current.is_sharing) {
        ui.showNotification(
            `${current.name.substring(0, 30)}が位置情報を共有しました`,
            'info',
            'fas fa-map-marker-alt',
            true
        );
    } else if (previous.is_sharing && !current.is_sharing) {
        ui.showNotification(
            `${current.name.substring(0, 30)}が共有を停止しました`,
            'warning',
            'fas fa-pause',
            true
        );
    }
    
    if (!previous.is_online && current.is_online) {
        ui.showNotification(
            `${current.name.substring(0, 30)}が復帰しました`,
            'success',
            'fas fa-wifi',
            true
        );
        
        // ★ 追加：オンライン復帰時のマーカー即座更新
        this.updateMarkerToOnlineState(current);
    } else if (previous.is_online && !current.is_online) {
        ui.showNotification(
            `${current.name.substring(0, 30)}がオフラインになりました`,
            'secondary',
            'fas fa-wifi-slash',
            true
        );
        
        // ★ 追加：オフライン移行時のマーカー即座更新
        this.updateMarkerToOfflineState(current);
    }
}

// === ★ 新規追加：オフライン状態への即座マーカー更新 ===
updateMarkerToOfflineState(participantData) {
    // 該当参加者のデータを取得
    const participant = state.participantsData.find(p => p.participant_id === participantData.participant_id);
    if (!participant) return;
    
    const hasValidCoords = participant.latitude !== null && 
                          participant.longitude !== null && 
                          participant.latitude !== 999.0 && 
                          participant.longitude !== 999.0 &&
                          !isNaN(participant.latitude) && 
                          !isNaN(participant.longitude);
    
    if (hasValidCoords) {
        const offlineLocation = {
            ...participant,
            isOffline: true,
            is_online: false,
            has_shared_before: true,
            status: participant.status || 'stopped',
            last_seen_at: participant.last_updated || new Date().toISOString()
        };
        
        console.log(`参加者 ${participantData.participant_id} を即座にオフラインマーカーに更新`);
        
        // ★ 追加：オフライン移行時にアニメーションを即座停止
        mapManager.stopRegularAnimation(participantData.participant_id);
        
        // ★ 追加：精度円を削除
        if (mapManager.accuracyCircles[participantData.participant_id]) {
            mapManager.map.removeLayer(mapManager.accuracyCircles[participantData.participant_id]);
            delete mapManager.accuracyCircles[participantData.participant_id];
        }
        
        // ★ 追加：アニメーション円を削除
        if (mapManager.animationCircles[participantData.participant_id]) {
            mapManager.map.removeLayer(mapManager.animationCircles[participantData.participant_id]);
            delete mapManager.animationCircles[participantData.participant_id];
        }
        
        mapManager.updateSingleMarker(offlineLocation);
        
        // 参加者リストも即座更新
        participantManager.updateDisplay();
    } else {
        // 位置情報がない場合はマーカーを削除
        console.log(`位置情報なしのため参加者 ${participantData.participant_id} のマーカーを削除`);
        mapManager.removeMarker(participantData.participant_id);
    }
}

// === ★ 新規追加：オンライン状態への即座マーカー更新 ===
updateMarkerToOnlineState(participantData) {
    // 該当参加者のデータを取得
    const participant = state.participantsData.find(p => p.participant_id === participantData.participant_id);
    if (!participant) return;
    
    // 有効な位置情報を持つ場合のみオンラインマーカーを表示
    const hasValidCoords = participant.latitude !== null && 
                          participant.longitude !== null && 
                          participant.latitude !== 999.0 && 
                          participant.longitude !== 999.0 &&
                          !isNaN(participant.latitude) && 
                          !isNaN(participant.longitude);
    
    if (hasValidCoords && participant.status === 'sharing') {
        const onlineLocation = {
            ...participant,
            isOffline: false,
            is_online: true
        };
        
        console.log(`参加者 ${participantData.participant_id} を即座にオンラインマーカーに更新`);
        mapManager.updateSingleMarker(onlineLocation);
        
        // 参加者リストも即座更新
        participantManager.updateDisplay();
    }
}
}

// === 位置情報管理クラス ===
class LocationManager {
    constructor() {
        this.watchId = null;
        this.locationInterval = null;
        this.backgroundLocationUpdate = null;
        this.forcedUpdateTimeout = null;
    }
    
    startSharing() {
        if (!navigator.geolocation) {
            ui.updateStatus('location', 'error', 'このブラウザでは位置情報がサポートされていません');
            return;
        }

        state.isSharing = true;
        state.lastSentPosition = null;
        state.lastSentTime = 0;

        if (this.forcedUpdateTimeout) {
            clearTimeout(this.forcedUpdateTimeout);
            this.forcedUpdateTimeout = null;
        }

        ui.updateStatus('location', 'waiting', '位置情報を取得中...');
        
        const options = {
            enableHighAccuracy: true,
            timeout: CONFIG.LOCATION_TIMEOUT,
            maximumAge: 2000
        };
        
        navigator.geolocation.getCurrentPosition(
            (position) => this.handleInitialPosition(position),
            (error) => this.handleLocationError(error),
            options
        );
        
        ui.updateSharingButton();
    }
    
    handleInitialPosition(position) {
        state.lastKnownPosition = position;
        
        this.sendLocationUpdate(position);
        state.lastSentPosition = position;
        state.lastSentTime = Date.now();
        
        this.updateLocationStatus();
        this.startTracking();
        this.startBackgroundLocationUpdate();
        
        // 自分の位置にフォーカス
        setTimeout(() => {
            if (mapManager.isInitialized() && position) {
                mapManager.focusOnPosition(position.coords.latitude, position.coords.longitude);
                state.followingParticipantId = state.participantId;
            }
        }, 500);
        
        state.save();
    }
    
    startTracking() {
        if (this.watchId) {
            navigator.geolocation.clearWatch(this.watchId);
        }
        
        this.watchId = navigator.geolocation.watchPosition(
            (position) => this.handlePositionUpdate(position),
            (error) => console.warn('位置情報監視エラー:', error),
            {
                enableHighAccuracy: true,
                timeout: 5000,
                maximumAge: 1000
            }
        );
    }
    
    handlePositionUpdate(position) {
        state.lastKnownPosition = position;
        this.updateLocationStatus();
        state.save();
        
        if (this.shouldSendUpdate(position)) {
            this.sendLocationUpdate(position);
            state.lastSentPosition = position;
            state.lastSentTime = Date.now();
            
            if (this.forcedUpdateTimeout) {
                clearTimeout(this.forcedUpdateTimeout);
                this.forcedUpdateTimeout = null;
            }
        }
        
        if (!this.forcedUpdateTimeout) {
            this.forcedUpdateTimeout = setTimeout(() => {
                if (state.lastKnownPosition) {
                    this.sendLocationUpdate(state.lastKnownPosition);
                    state.lastSentPosition = state.lastKnownPosition;
                    state.lastSentTime = Date.now();
                }
                this.forcedUpdateTimeout = null;
            }, CONFIG.MAX_TIME_WITHOUT_UPDATE);
        }
    }
    
    shouldSendUpdate(position) {
    const now = Date.now();
    
    if (now - state.lastSentTime < CONFIG.MIN_TIME_BETWEEN_UPDATES) {
        return false;
    }
    
    if (!state.lastSentPosition) {
        return true;
    }
    
    const distance = this.calculateDistance(
        state.lastSentPosition.coords.latitude,
        state.lastSentPosition.coords.longitude,
        position.coords.latitude,
        position.coords.longitude
    );
    
    // 移動閾値を超えた場合
    if (distance >= CONFIG.MOVEMENT_THRESHOLD) {
        return true;
    }
    
    // 最大無送信時間を超えた場合（生存確認）
    if (now - state.lastSentTime >= CONFIG.MAX_TIME_WITHOUT_UPDATE) { // lastSentTime を state.lastSentTime に修正
        return true;
    }
    
    return false;
}
    

    
    sendLocationUpdate(position) {
        const locationData = {
            type: 'location_update',
            participant_id: state.participantId,
            participant_name: state.getParticipantName(),
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracy: this.validateAccuracy(position.coords.accuracy),
            timestamp: new Date().toISOString(),
            is_background: state.isInBackground
        };
        
        wsManager.send(locationData);
    }
    
    validateAccuracy(accuracy) {
        if (!accuracy || accuracy <= 0 || accuracy > 1000) {
            return null;
        }
        return Math.round(accuracy);
    }
    
    stopSharing() {
    console.log('位置情報共有を停止中...');
    
    if (this.watchId) {
        navigator.geolocation.clearWatch(this.watchId);
        this.watchId = null;
    }
    
    if (this.locationInterval) {
        clearInterval(this.locationInterval);
        this.locationInterval = null;
    }
    
    this.stopBackgroundLocationUpdate();
    
    if (this.forcedUpdateTimeout) {
        clearTimeout(this.forcedUpdateTimeout);
        this.forcedUpdateTimeout = null;
    }
    
    state.lastSentPosition = null;
    state.lastSentTime = 0;
    state.isSharing = false;
    
    // ★ 修正：共有停止時に即座にマーカーを削除
    mapManager.removeOwnMarker();
    
    // ★ 追加：参加者データの位置情報もクリア
    state.participantsData = state.participantsData.map(p => {
        if (p.participant_id === state.participantId) {
            return {
                ...p,
                latitude: null,
                longitude: null,
                accuracy: null,
                status: 'waiting',
                is_online: true,
                has_shared_before: false // ★ 追加：共有履歴もリセット
            };
        }
        return p;
    });
    
    // 共有停止通知を送信
    const stopSharingData = {
        type: 'stop_sharing',
        participant_id: state.participantId,
        participant_name: state.getParticipantName(),
        is_background: state.isInBackground,
        clear_location: true,
        remove_marker: true, // ★ 追加：マーカー削除フラグ
        timestamp: new Date().toISOString()
    };
    
    wsManager.send(stopSharingData);
    
    ui.updateSharingButton();
    this.updateLocationStatus();
    state.save();
}
    
    handleLocationError(error) {
        let message = '';
        switch(error.code) {
            case error.PERMISSION_DENIED:
                message = '位置情報の利用が拒否されました';
                ui.updateStatus('location', 'error', message);
                state.isSharing = false;
                ui.updateSharingButton();
                break;
            case error.POSITION_UNAVAILABLE:
                message = '位置情報が取得できませんでした';
                ui.updateStatus('location', 'error', message);
                break;
            case error.TIMEOUT:
                message = '位置情報の取得がタイムアウトしました';
                ui.updateStatus('location', 'waiting', message + ' - 再試行中...');
                break;
        }
        console.warn('位置情報エラー:', message, error);
    }
    
    updateLocationStatus() {
        if (!ui.elements.locationStatus) return;
        
        if (!state.isSharing) {
            ui.updateStatus('location', 'waiting', '参加中（未共有）');
            return;
        }
        
        const hasValidLocation = state.lastKnownPosition && 
                               state.lastKnownPosition.coords &&
                               state.lastKnownPosition.coords.latitude !== null && 
                               state.lastKnownPosition.coords.longitude !== null && 
                               !isNaN(state.lastKnownPosition.coords.latitude) && 
                               !isNaN(state.lastKnownPosition.coords.longitude);
        
        if (!hasValidLocation) {
            ui.updateStatus('location', 'waiting', '状態確認中');
            return;
        }
        
        if (state.isInBackground) {
            ui.updateStatus('location', 'background', 'バックグラウンド');
        } else {
            ui.updateStatus('location', 'active', 'オンライン');
        }
    }
    
    startBackgroundLocationUpdate() {
        if (this.backgroundLocationUpdate) {
            clearInterval(this.backgroundLocationUpdate);
        }
        
        const updateInterval = wsManager.isMobileDevice() ? CONFIG.BACKGROUND_UPDATE_INTERVAL : 10000;
        
        this.backgroundLocationUpdate = setInterval(() => {
            if (state.isInBackground && state.isSharing && state.lastKnownPosition) {
                console.log('バックグラウンド位置更新');
                this.sendLocationUpdate(state.lastKnownPosition);
            }
        }, updateInterval);
    }
    
    stopBackgroundLocationUpdate() {
        if (this.backgroundLocationUpdate) {
            clearInterval(this.backgroundLocationUpdate);
            this.backgroundLocationUpdate = null;
        }
    }
        calculateDistance(lat1, lon1, lat2, lon2) {
        const R = 6371000;
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLon = (lon2 - lon1) * Math.PI / 180;
        const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
                  Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                  Math.sin(dLon/2) * Math.sin(dLon/2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
        return R * c;
    }
}

// === マップ管理クラス ===
class MapManager {
    constructor() {
        this.map = null;
        this.markers = {};
        this.accuracyCircles = {};
        this.animationCircles = {};
        this.regularAnimationIntervals = {};
        this.markerUpdateQueue = new Map();
        this.mapInitialized = false;
        this.clusters = new Map();
        this.clusterConnections = {}; // クラスター接続線
        this.pulseAnimations = {}; // パルスアニメーション
        this.openClusterPopups = new Map(); // 開いているクラスターポップアップを追跡
    }
    
    init() {
        this.map = L.map('map').setView([35.6762, 139.6503], 13);
        
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© OpenStreetMap contributors'
        }).addTo(this.map);
        
        this.setupEventHandlers();
        this.mapInitialized = true;
    }
    // 密集グループを検出して処理
    detectAndHandleClusters(locations) {
        const clusters = new Map();
        const processed = new Set();

        locations.forEach((location, index) => {
            if (processed.has(location.participant_id)) return;

            const cluster = [location];
            processed.add(location.participant_id);

            // 他の参加者との距離をチェック
            locations.forEach((otherLocation, otherIndex) => {
                if (index === otherIndex || processed.has(otherLocation.participant_id)) return;

                const distance = this.calculateDistance(
                    location.latitude, location.longitude,
                    otherLocation.latitude, otherLocation.longitude
                );

                if (distance <= CONFIG.CLUSTERING_DISTANCE) {
                    cluster.push(otherLocation);
                    processed.add(otherLocation.participant_id);
                }
            });

            if (cluster.length > 1) {
                const centerLat = cluster.reduce((sum, loc) => sum + loc.latitude, 0) / cluster.length;
                const centerLng = cluster.reduce((sum, loc) => sum + loc.longitude, 0) / cluster.length;
                
                clusters.set(`cluster_${index}`, {
                    participants: cluster,
                    centerLat,
                    centerLng,
                    isCluster: true
                });
            } else {
                clusters.set(location.participant_id, {
                    participants: [location],
                    centerLat: location.latitude,
                    centerLng: location.longitude,
                    isCluster: false
                });
            }
        });

        return clusters;
    }
        calculateDistance(lat1, lon1, lat2, lon2) {
        const R = 6371000;
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLon = (lon2 - lon1) * Math.PI / 180;
        const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
                  Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                  Math.sin(dLon/2) * Math.sin(dLon/2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
        return R * c;
    }
    // === マップ管理クラス - setupEventHandlers メソッドに追加 ===
setupEventHandlers() {
    this.map.on('dragstart', () => {
        state.userInteracted = true;
        state.autoFitEnabled = false;
        
        // 個人追従のみ解除（グループ追従は継続）
        if (state.followingParticipantId && !state.followingGroup) {
            state.followingParticipantId = null;
            console.log('ドラッグ操作により個人追従を解除しました');
        } else if (state.followingGroup) {
            // グループ追従も解除する場合
            state.followingGroup = null;
            state.followingParticipantId = null;
            this.stopGroupFollowingTimer();
            console.log('ドラッグ操作によりグループ追従を解除しました');
        }
    });

    this.map.on('zoomstart', () => {
        state.userInteracted = true;
        state.autoFitEnabled = false;
        console.log('ズーム操作 - 追従は継続、自動調整のみ無効化');
    });

    this.map.on('click', (e) => {
        if (!e.originalEvent.target.closest('.custom-marker') && 
            !e.originalEvent.target.closest('.leaflet-popup')) {
            
            // 個人追従のみ解除
            if (state.followingParticipantId && !state.followingGroup) {
                state.followingParticipantId = null;
                console.log('マップクリックにより個人追従を解除しました');
            }
            
            // グループ追従も解除する場合
            if (state.followingGroup) {
                state.followingGroup = null;
                state.followingParticipantId = null;
                this.stopGroupFollowingTimer();
                console.log('マップクリックによりグループ追従を解除しました');
            }
        }
    });
}
    
    isInitialized() {
        return this.mapInitialized;
    }
    
    focusOnPosition(lat, lng, zoom = 15) {
        if (this.mapInitialized) {
            this.map.setView([lat, lng], Math.max(this.map.getZoom(), zoom));
        }
    }
    
    // === マップ管理クラス - updateMarkers メソッドの修正 ===
updateMarkers(locations) {
    if (!this.mapInitialized) return;
    
    const currentMarkerIds = new Set(Object.keys(this.markers));
    
    // オンライン参加者の判定
    const onlineLocations = locations.filter(loc => {
        const hasValidCoords = loc.latitude !== null && 
                              loc.longitude !== null && 
                              loc.latitude !== 999.0 && 
                              loc.longitude !== 999.0 &&
                              !isNaN(loc.latitude) && 
                              !isNaN(loc.longitude);
        
        return hasValidCoords && loc.is_online === true && loc.status === 'sharing';
    });

    // オフライン参加者の判定
    const offlineLocations = locations.filter(loc => {
        const hasValidCoords = loc.latitude !== null && 
                              loc.longitude !== null && 
                              loc.latitude !== 999.0 && 
                              loc.longitude !== 999.0 &&
                              !isNaN(loc.latitude) && 
                              !isNaN(loc.longitude);
        
        const isOffline = loc.is_online === false || loc.status === 'stopped';
        const hasSharedBefore = loc.has_shared_before === true;
        
        return hasValidCoords && isOffline && hasSharedBefore;
    });

    console.log(`マーカー更新（リアルタイム対応）: オンライン ${onlineLocations.length}人、オフライン ${offlineLocations.length}人`);

    // ★ 修正：削除条件を厳密化 - 共有停止時は即座に削除
    const allValidLocationIds = new Set([
        ...onlineLocations.map(loc => loc.participant_id),
        ...offlineLocations.map(loc => loc.participant_id)
    ]);
    
    const markersToRemove = [...currentMarkerIds].filter(id => {
        const location = locations.find(loc => loc.participant_id === id);
        if (!location) return true;
        
        const hasValidCoords = location.latitude !== null && 
                              location.longitude !== null && 
                              location.latitude !== 999.0 && 
                              location.longitude !== 999.0 &&
                              !isNaN(location.latitude) && 
                              !isNaN(location.longitude);
        
        // ★ 修正：共有停止（waiting状態）で位置情報がある場合も削除対象に
        if (location.status === 'waiting' && hasValidCoords) {
            console.log(`共有停止により削除対象: ${id} (status: waiting)`);
            return true;
        }
        
        // 従来の削除条件：位置情報なし＋共有履歴なし＋未共有状態
        return !hasValidCoords && !location.has_shared_before && location.status === 'waiting';
    });
    
    // 不要なマーカーを削除
    markersToRemove.forEach(id => {
        console.log(`マーカー削除: ${id}`);
        this.removeMarker(id);
    });

    // 以下、既存の処理は変更なし...
    const clusters = this.detectAndHandleClusters(onlineLocations);
    this.clearAllClusterConnections();
    
    clusters.forEach((cluster, clusterId) => {
        if (cluster.isCluster) {
            this.updateClusterMarkers(cluster, clusterId);
        } else {
            const onlineLocation = {
                ...cluster.participants[0],
                isOffline: false,
                is_online: true
            };
            this.updateSingleMarker(onlineLocation);
        }
    });

    offlineLocations.forEach(location => {
        const offlineLocation = {
            ...location,
            isOffline: true,
            is_online: false,
            isInCluster: false,
            clusterSize: 1
        };
        
        console.log(`オフラインマーカー更新（リアルタイム）: ${location.participant_id} (${location.participant_name})`);
        this.updateSingleMarker(offlineLocation);
    });
    
    this.validateMarkerStates(locations);
}
// === ★ 新規追加：マーカー状態の検証メソッド ===
validateMarkerStates(locations) {
    const markerCount = Object.keys(this.markers).length;
    const locationCount = locations.filter(loc => {
        const hasValidCoords = loc.latitude !== null && 
                              loc.longitude !== null && 
                              loc.latitude !== 999.0 && 
                              loc.longitude !== 999.0 &&
                              !isNaN(loc.latitude) && 
                              !isNaN(loc.longitude);
        
        const shouldShowMarker = (loc.is_online && loc.status === 'sharing') ||
                               (!loc.is_online && loc.has_shared_before);
        
        return hasValidCoords && shouldShowMarker;
    }).length;
    
    console.log(`マーカー状態検証: 表示中 ${markerCount}個、期待値 ${locationCount}個`);
    
    // 不整合があれば警告
    if (markerCount !== locationCount) {
        console.warn(`マーカー数不整合検出: 表示 ${markerCount} ≠ 期待 ${locationCount}`);
        
        // 詳細ログ
        Object.keys(this.markers).forEach(id => {
            const location = locations.find(loc => loc.participant_id === id);
            if (location) {
                console.log(`マーカー存在: ${id} - オンライン: ${location.is_online}, 状態: ${location.status}`);
            } else {
                console.warn(`マーカー存在だが参加者データなし: ${id}`);
            }
        });
    }
}
// === マップ管理クラス - 新しいメソッドを追加 ===
clearAllClusterConnections() {
    Object.keys(this.clusterConnections).forEach(clusterId => {
        if (this.clusterConnections[clusterId]) {
            this.map.removeLayer(this.clusterConnections[clusterId]);
        }
    });
    this.clusterConnections = {};
}
    // クラスターマーカーの更新
    updateClusterMarkers(cluster, clusterId) {
    const participants = cluster.participants;
    const centerLat = cluster.centerLat;
    const centerLng = cluster.centerLng;

    let shouldAutoReopen = false;
    if (this.pendingClusterReopens) {
        shouldAutoReopen = this.pendingClusterReopens.has(clusterId);
    }

    // 接続線を描画（★ 修正済み：色同期対応）
    this.drawClusterConnections(cluster, clusterId);

    // 各参加者を固定位置に配置（participant_idでソートして順序を固定）
    const sortedParticipants = participants.sort((a, b) => a.participant_id.localeCompare(b.participant_id));
    
    sortedParticipants.forEach((participant, index) => {
        const angle = (2 * Math.PI * index) / sortedParticipants.length;
        
        // 固定半径で円形配置
        const radius = CONFIG.CLUSTER_OFFSET_RADIUS;
        
        const offsetLat = centerLat + (radius * 0.00001) * Math.cos(angle);
        const offsetLng = centerLng + (radius * 0.00001) * Math.sin(angle);

        const offsetParticipant = {
            ...participant,
            latitude: offsetLat,
            longitude: offsetLng,
            isInCluster: true,
            clusterSize: sortedParticipants.length,
            clusterIndex: index,
            clusterCenter: { lat: centerLat, lng: centerLng }
        };

        this.updateSingleMarker(offsetParticipant);
    });

    // 保留中の再表示処理
    if (shouldAutoReopen) {
        const connectionGroup = this.clusterConnections[clusterId];
        if (connectionGroup) {
            connectionGroup.eachLayer(layer => {
                if (layer instanceof L.Marker) {
                    this.processPendingClusterReopens(clusterId, layer, participants);
                }
            });
        }
    }
}
    // クラスター接続線を描画
    drawClusterConnections(cluster, clusterId) {
    // 既存の接続線を削除
    if (this.clusterConnections[clusterId]) {
        this.map.removeLayer(this.clusterConnections[clusterId]);
    }

    const participants = cluster.participants;
    if (participants.length < 2) return;

    const centerLat = cluster.centerLat;
    const centerLng = cluster.centerLng;

    // ★ 修正：参加者をソートして順序を固定（マーカー配置と同じ順序にする）
    const sortedParticipants = participants.sort((a, b) => a.participant_id.localeCompare(b.participant_id));

    // 参加者同士を繋ぐ美しい線
    const connectionLines = [];
    sortedParticipants.forEach((participant, index) => {
        const angle = (2 * Math.PI * index) / sortedParticipants.length;
        const spiralRadius = CONFIG.CLUSTER_OFFSET_RADIUS * (0.7 + (index * 0.1));
        const spiralAngle = angle + (index * 0.3);
        
        const offsetLat = centerLat + (spiralRadius * 0.00001) * Math.cos(spiralAngle);
        const offsetLng = centerLng + (spiralRadius * 0.00001) * Math.sin(spiralAngle);

        // 中心から各マーカーへの線
        connectionLines.push({
            line: [[centerLat, centerLng], [offsetLat, offsetLng]],
            participant: participant  // ★ 修正：参加者情報も保存
        });
    });

    // グラデーション効果のある接続線
    const connectionGroup = L.layerGroup();
    connectionLines.forEach((connectionData, index) => {
        // ★ 修正：対応する参加者の色を正確に取得
        const participantColor = this.getParticipantColor(connectionData.participant.participant_id);
        
        const polyline = L.polyline(connectionData.line, {
            color: participantColor, // ★ 修正：各参加者の個別色を使用
            weight: 5,
            opacity: 0.6,
            dashArray: '5, 10',
            className: 'cluster-connection-line',
            interactive: false,
            bubblingMouseEvents: false,
            pane: 'overlayPane'
        });

        // DOMレベルでもpointer-eventsを無効化
        polyline.on('add', () => {
            if (polyline._path) {
                polyline._path.style.pointerEvents = 'none';
                polyline._path.style.zIndex = '-1';
            }
        });

        connectionGroup.addLayer(polyline);
    });

    // 中心にマップピンアイコンを表示（既存のコード - 変更なし）
    const centerPinIcon = this.createClusterCenterPin(participants);
    const centerMarker = L.marker([centerLat, centerLng], {
        icon: centerPinIcon,
        zIndexOffset: 1000 // マーカーは最上位に配置
    });

    // 以下、既存のポップアップ処理は変更なし...
    const centerPopupContent = this.createClusterCenterPopup(participants, centerLat, centerLng);
    
    centerMarker.bindPopup(centerPopupContent, {
        closeButton: true,
        autoClose: false,
        closeOnClick: false,
        closeOnEscapeKey: true,
        keepInView: true,
        autoPan: false,
        maxWidth: 300,
        offset: [0, -15]
    });

    const wasOpen = this.isClusterPopupOpen(clusterId);
    
    centerMarker.on('click', (e) => {
        console.log(`クラスター中心をクリック - ${participants.length}人のグループ`);
        centerMarker.openPopup();
        this.trackOpenClusterPopup(clusterId, centerMarker, participants);
        L.DomEvent.stopPropagation(e);
    });

    centerMarker.on('popupclose', (e) => {
        console.log(`クラスターポップアップが閉じられました: ${clusterId}`);
        this.untrackClusterPopup(clusterId);
        this.manuallyClosedClusters = this.manuallyClosedClusters || new Set();
        this.manuallyClosedClusters.add(clusterId);
        setTimeout(() => {
            if (this.manuallyClosedClusters) {
                this.manuallyClosedClusters.delete(clusterId);
            }
        }, 5000);
    });

    connectionGroup.addLayer(centerMarker);

    this.clusterConnections[clusterId] = connectionGroup;
    connectionGroup.addTo(this.map);
    
    if (wasOpen && !this.isManuallyClosedCluster(clusterId)) {
        setTimeout(() => {
            console.log(`クラスターポップアップを自動再表示: ${clusterId}`);
            if (this.map.hasLayer(centerMarker)) {
                centerMarker.openPopup();
                this.trackOpenClusterPopup(clusterId, centerMarker, participants);
                console.log(`✅ クラスターポップアップ再表示成功: ${clusterId}`);
            } else {
                console.warn(`❌ マーカーがマップに存在しないため再表示失敗: ${clusterId}`);
            }
        }, 200);
    }
}

// ★ 新規追加：クラスターが手動で閉じられたかを確認
isManuallyClosedCluster(clusterId) {
    return (this.manuallyClosedClusters && this.manuallyClosedClusters.has(clusterId)) || false;
}

// ★ 新規追加：クラスターポップアップが現在開いているかを確認
isClusterPopupOpen(clusterId) {
    const tracked = this.openClusterPopups.get(clusterId);
    if (!tracked) return false;
    
    // マーカーが存在してポップアップが開いているかを確認
    if (tracked.marker && this.map.hasLayer(tracked.marker)) {
        const popup = tracked.marker.getPopup();
        return popup && this.map.hasLayer(popup);
    }
    
    return false;
}
    
    // ★ 新規追加：開いているクラスターポップアップを追跡
    trackOpenClusterPopup(clusterId, marker, participants) {
    const trackingInfo = {
        marker: marker,
        participants: participants.map(p => ({
            id: p.participant_id,
            name: p.participant_name || `参加者${p.participant_id.substring(0, 4)}`
        })),
        openedAt: Date.now(),
        clusterId: clusterId,
        centerLat: marker.getLatLng().lat,
        centerLng: marker.getLatLng().lng
    };
    
    this.openClusterPopups.set(clusterId, trackingInfo);
    console.log(`🎯 クラスターポップアップ追跡開始: ${clusterId} (${participants.length}人)`);
    console.log(`   参加者: ${trackingInfo.participants.map(p => p.name).join(', ')}`);
}
    
    // ★ 新規追加：クラスターポップアップの追跡を停止
    untrackClusterPopup(clusterId) {
    const tracked = this.openClusterPopups.get(clusterId);
    if (tracked) {
        console.log(`🎯 クラスターポップアップ追跡停止: ${clusterId}`);
        console.log(`   開いていた時間: ${((Date.now() - tracked.openedAt) / 1000).toFixed(1)}秒`);
        this.openClusterPopups.delete(clusterId);
    }
}
    
    // ★ 新規追加：必要に応じてクラスターポップアップを再表示
    reopenClusterPopupIfNeeded(clusterId, newMarker, participants) {
        const tracked = this.openClusterPopups.get(clusterId);
        
        if (!tracked) return; // 追跡されていない場合はスキップ
        
        const participantIds = participants.map(p => p.participant_id);
        const trackedIds = tracked.participants;
        
        // 参加者構成をログ出力
        const sameParticipants = participantIds.length === trackedIds.length &&
                                participantIds.every(id => trackedIds.includes(id));
        
        if (!sameParticipants) {
            console.log(`クラスター構成変更検出: ${clusterId}`);
            console.log(`前回: [${trackedIds.join(', ')}]`);
            console.log(`今回: [${participantIds.join(', ')}]`);
        }
        
        // ★ 修正：参加者構成が変わっても×ボタンで閉じない限りは常に再表示
        setTimeout(() => {
            const statusMsg = sameParticipants ? '同じ構成で再表示' : '構成変更でも再表示';
            console.log(`クラスターポップアップを自動再表示: ${clusterId} (${statusMsg})`);
            newMarker.openPopup();
            
            // 新しいマーカーと参加者構成で追跡情報を更新
            this.trackOpenClusterPopup(clusterId, newMarker, participants);
        }, 100); // 少し遅延させて確実に表示
    }
    
    // ★ 新規追加：全てのクラスターポップアップ追跡をクリア
    clearAllClusterPopupTracking() {
        this.openClusterPopups.clear();
        console.log('全てのクラスターポップアップ追跡をクリア');
    }
    
    // === 既存の clearAllClusterConnections メソッドを修正 ===
    clearAllClusterConnections() {
    // 開いているポップアップの情報を一時保存
    const openPopupsInfo = new Map();
    this.openClusterPopups.forEach((info, clusterId) => {
        if (this.isClusterPopupOpen(clusterId)) {
            openPopupsInfo.set(clusterId, {
                participants: info.participants,
                openedAt: info.openedAt
            });
            console.log(`📝 保存: ${clusterId} のポップアップ情報`);
        }
    });
    
    // 既存のクリーンアップ処理
    Object.keys(this.clusterConnections).forEach(clusterId => {
        if (this.clusterConnections[clusterId]) {
            this.map.removeLayer(this.clusterConnections[clusterId]);
        }
    });
    this.clusterConnections = {};
    
    // ポップアップ追跡情報をクリア
    this.openClusterPopups.clear();
    
    // 開いていたポップアップ情報を復元（次の再描画で使用）
    this.pendingClusterReopens = openPopupsInfo;
    
    console.log(`🧹 クラスター接続線クリア完了 (${openPopupsInfo.size}個のポップアップ情報を保存)`);
}

// ★ 新規追加：保留中のポップアップ再表示を処理
processPendingClusterReopens(clusterId, marker, participants) {
    if (!this.pendingClusterReopens) return false;
    
    const pendingInfo = this.pendingClusterReopens.get(clusterId);
    if (!pendingInfo) return false;
    
    console.log(`🔄 保留中のポップアップを処理: ${clusterId}`);
    
    // 参加者構成が同じかチェック
    const currentParticipantIds = participants.map(p => p.participant_id).sort();
    const pendingParticipantIds = pendingInfo.participants.map(p => p.id).sort();
    
    const sameComposition = currentParticipantIds.length === pendingParticipantIds.length &&
                           currentParticipantIds.every((id, index) => id === pendingParticipantIds[index]);
    
    if (sameComposition) {
        // 少し遅延させてポップアップを再表示
        setTimeout(() => {
            if (this.map.hasLayer(marker)) {
                marker.openPopup();
                this.trackOpenClusterPopup(clusterId, marker, participants);
                console.log(`✅ 保留ポップアップ再表示成功: ${clusterId}`);
            }
        }, 150);
        
        // 処理済みなので削除
        this.pendingClusterReopens.delete(clusterId);
        return true;
    }
    
    console.log(`⚠️ 参加者構成変更のため保留ポップアップをスキップ: ${clusterId}`);
    this.pendingClusterReopens.delete(clusterId);
    return false;
}

// === 新規追加：クラスター中心ピンアイコン作成 ===
createClusterCenterPin(participants) {
    const memberCount = participants.length;
    

    const baseColor = '#FFD700';
    
    const pinHtml = `
        <div class="cluster-center-pin" style="
            position: relative;
            width: 48px;
            height: 48px;
            display: flex;
            align-items: center;
            justify-content: center;
        ">
            <!-- マップピンのSVGアイコン -->
            <svg width="48" height="48" viewBox="0 0 24 24" style="
                filter: drop-shadow(0 4px 8px rgba(0,0,0,0.3));
                animation: clusterPinPulse 2s infinite ease-in-out;
            ">
                <path fill="${baseColor}" stroke="white" stroke-width="2" d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7z"/>
                <circle cx="12" cy="9" r="2.5" fill="white"/>
            </svg>
            
            <!-- メンバー数バッジ -->
            <div style="
                position: absolute;
                top: -8px;
                right: -8px;
                background: linear-gradient(135deg, #ff6b6b, #ee5a52);
                color: white;
                font-size: 12px;
                font-weight: bold;
                padding: 4px 6px;
                border-radius: 50%;
                min-width: 24px;
                height: 24px;
                display: flex;
                align-items: center;
                justify-content: center;
                border: 2px solid white;
                box-shadow: 0 2px 8px rgba(255, 107, 107, 0.4);
                animation: clusterBadgeBounce 1.5s infinite;
            ">
                ${memberCount}
            </div>
            
            <!-- 集合アイコン -->
            <div style="
                position: absolute;
                bottom: -6px;
                left: 50%;
                transform: translateX(-50%);
                font-size: 16px;
                animation: clusterIconFloat 2.5s infinite ease-in-out;
            ">👥</div>
        </div>
        
        <style>
            @keyframes clusterPinPulse {
                0%, 100% { 
                    transform: scale(1);
                    opacity: 1;
                }
                50% { 
                    transform: scale(1.05);
                    opacity: 0.9;
                }
            }
            
            @keyframes clusterBadgeBounce {
                0%, 100% { transform: scale(1) rotate(0deg); }
                25% { transform: scale(1.1) rotate(-5deg); }
                75% { transform: scale(1.05) rotate(5deg); }
            }
            
            @keyframes clusterIconFloat {
                0%, 100% { transform: translateX(-50%) translateY(0px); }
                50% { transform: translateX(-50%) translateY(-3px); }
            }
        </style>
    `;
    
    return L.divIcon({
        html: pinHtml,
        className: 'cluster-center-pin-icon',
        iconSize: [48, 48],
        iconAnchor: [24, 48], // ピンの先端を中心座標に合わせる
        popupAnchor: [0, -48]
    });
}

// === 新規追加：クラスター中心ピンのポップアップ内容作成 ===
// === マップ管理クラス - createClusterCenterPopup メソッドの修正 ===
createClusterCenterPopup(participants, centerLat, centerLng) {
    const popupDiv = document.createElement('div');
    popupDiv.style.minWidth = '200px';
    popupDiv.style.maxWidth = '400px';
    
    // ヘッダー
    const headerDiv = document.createElement('div');
    headerDiv.style.cssText = `
        background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
        color: white;
        padding: 8px 12px;
        margin: -9px -12px 12px -12px;
        border-radius: 8px 8px 0 0;
        font-weight: bold;
        text-align: center;
    `;
    headerDiv.innerHTML = `<i class="fas fa-users"></i> グループ集合地点 (${participants.length}人)`;
    popupDiv.appendChild(headerDiv);
    
    // 座標情報
    const locationDiv = document.createElement('div');
    locationDiv.style.cssText = 'margin-bottom: 12px; font-size: 12px; color: #666;';
    locationDiv.innerHTML = `
        📍 ${centerLat.toFixed(6)}, ${centerLng.toFixed(6)}<br>
        <small>※ メンバーの中心座標</small>
    `;
    popupDiv.appendChild(locationDiv);
    
    // メンバーリスト
    const membersDiv = document.createElement('div');
    membersDiv.innerHTML = '<strong style="color: #333;">📝 メンバー:</strong>';
    popupDiv.appendChild(membersDiv);
    
    const membersList = document.createElement('ul');
    membersList.style.cssText = `
        margin: 8px 0 0 0; 
        padding-left: 16px; 
        max-height: ${participants.length > 5 ? '120px' : 'auto'}; 
        overflow-y: ${participants.length > 5 ? 'auto' : 'visible'};
    `;
    
    participants.forEach((participant, index) => {
        const li = document.createElement('li');
        const color = this.getParticipantColor(participant.participant_id);
        const name = (participant.participant_name || `参加者${participant.participant_id.substring(0, 4)}`).substring(0, 25);
        
        li.style.cssText = 'margin-bottom: 4px; font-size: 13px;';
        li.innerHTML = `
            <span style="
                display: inline-block;
                width: 12px;
                height: 12px;
                background: ${color};
                border-radius: 50%;
                margin-right: 6px;
                vertical-align: middle;
            "></span>
            <strong style="color: ${color};">${name}</strong>
            ${participant.participant_id === state.participantId ? '<span style="color: #007bff; font-size: 11px;">(自分)</span>' : ''}
        `;
        membersList.appendChild(li);
    });
    
    popupDiv.appendChild(membersList);
    
    // ★ 修正：アクションボタンを横並び＋縦並びのレイアウトに変更
    const actionsDiv = document.createElement('div');
    actionsDiv.style.cssText = `
        margin-top: 12px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        align-items: stretch;
    `;
    
    // ★ 新規追加：上段ボタン（グループ追従＋全体表示を横並び）
    const topButtonsDiv = document.createElement('div');
    topButtonsDiv.style.cssText = `
        display: flex;
        gap: 6px;
        align-items: stretch;
    `;
    
    const focusButton = document.createElement('button');
    focusButton.className = 'btn btn-sm btn-primary';
    focusButton.innerHTML = '<i class="fas fa-crosshairs"></i> 追従';
    focusButton.style.cssText = `
        flex: 1;
        min-height: 32px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        transition: all 0.2s ease;
        font-size: 12px;
    `;
    
    const resetButton = document.createElement('button');
    resetButton.className = 'btn btn-sm btn-outline-secondary';
    resetButton.innerHTML = '<i class="fas fa-expand-arrows-alt"></i> 全体';
    resetButton.style.cssText = `
        flex: 1;
        min-height: 32px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        transition: all 0.2s ease;
        font-size: 12px;
    `;
    
    // ★ 新規追加：下段ボタン（Google Maps案内）
    const navigationButton = document.createElement('button');
    navigationButton.className = 'btn btn-sm btn-success';
    navigationButton.innerHTML = '<i class="fas fa-route"></i> Google Mapsで集合地点に案内';
    navigationButton.style.cssText = `
        width: 100%;
        min-height: 34px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        transition: all 0.2s ease;
        font-size: 13px;
        font-weight: 500;
    `;
    
    // ★ 修正：ボタン状態を更新する関数（レイアウト安定化対応）
    const updateButtonStates = () => {
        // 追従ボタンの状態更新
        const isFollowingGroup = state.followingGroup && 
            state.followingGroup.some(id => participants.map(p => p.participant_id).includes(id));
        
        // 全体表示ボタンは常にリセット（一時的な成功表示後）
        resetButton.innerHTML = '<i class="fas fa-expand-arrows-alt"></i> 全体';
        resetButton.className = 'btn btn-sm btn-outline-secondary';
        resetButton.disabled = false;
        resetButton.style.cssText = `
            flex: 1;
            min-height: 32px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            transition: all 0.2s ease;
            font-size: 12px;
            opacity: 1;
            cursor: pointer;
        `;
        
        // ★ 追加：レイアウトの強制リフロー
        actionsDiv.style.display = 'none';
        actionsDiv.offsetHeight; // 強制リフロー
        actionsDiv.style.display = 'flex';
        
        console.log('ボタン状態更新完了（レイアウト安定化処理済み）');
    };
    
    // ★ 修正：追従ボタンのイベントハンドラー
    focusButton.onclick = () => {
        this.startGroupFollowing(participants);
        
        // ★ 追加：即座に状態更新（アニメーション付き）
        focusButton.style.transform = 'scale(0.95)';
        setTimeout(() => {
            updateButtonStates();
            focusButton.style.transform = 'scale(1)';
        }, 100);
        
        this.map.closePopup();
    };
    
    // ★ 修正：全体表示ボタンのイベントハンドラー
    resetButton.onclick = () => {
        this.focusOnGroupOnly(participants);
        
        // ★ 修正：一時的に成功状態を表示（レイアウト安定化対応）
        resetButton.innerHTML = '<i class="fas fa-check"></i> ✓';
        resetButton.className = 'btn btn-sm btn-success';
        resetButton.disabled = true;
        resetButton.style.cssText = `
            flex: 1;
            min-height: 32px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            transition: all 0.2s ease;
            font-size: 12px;
            opacity: 0.8;
            cursor: not-allowed;
        `;
        
        // ★ 追加：レイアウトの強制更新
        actionsDiv.style.display = 'none';
        actionsDiv.offsetHeight;
        actionsDiv.style.display = 'flex';
        
        // 1秒後に元に戻す
        setTimeout(() => {
            updateButtonStates();
        }, 1000);
        
        this.map.closePopup();
    };
    
    // ★ 新規追加：Google Maps案内ボタンのイベントハンドラー
    navigationButton.onclick = () => {
        this.openGoogleMapsNavigationToClusterCenter(centerLat, centerLng, participants);
        
        // 成功状態を一時表示
        navigationButton.innerHTML = '<i class="fas fa-check"></i> 案内を開始しました';
        navigationButton.className = 'btn btn-sm btn-success';
        navigationButton.disabled = true;
        navigationButton.style.opacity = '0.8';
        
        setTimeout(() => {
            navigationButton.innerHTML = '<i class="fas fa-route"></i> Google Mapsで集合地点に案内';
            navigationButton.className = 'btn btn-sm btn-success';
            navigationButton.disabled = false;
            navigationButton.style.opacity = '1';
        }, 2000);
        
        // ポップアップは少し遅らせて閉じる（成功表示を見せるため）
        setTimeout(() => {
            this.map.closePopup();
        }, 1500);
    };
    
    // ★ 新規追加：案内ボタンのホバー効果
    navigationButton.onmouseenter = () => {
        if (!navigationButton.disabled) {
            navigationButton.style.transform = 'scale(1.02)';
            navigationButton.style.boxShadow = '0 4px 12px rgba(40, 167, 69, 0.3)';
        }
    };
    
    navigationButton.onmouseleave = () => {
        navigationButton.style.transform = 'scale(1)';
        navigationButton.style.boxShadow = 'none';
    };
    
    // ★ 修正：定期的なボタン状態更新（レイアウト保持対応）
    const buttonUpdateInterval = setInterval(() => {
        // ポップアップが開いている間のみ更新
        if (popupDiv.closest('.leaflet-popup-content')) {
            const previousFollowingState = focusButton.disabled;
            updateButtonStates();
            
            // 状態が変化した場合のみログ出力
            if (previousFollowingState !== focusButton.disabled) {
                console.log('集合ポップアップボタン状態変化検出');
            }
        } else {
            // ポップアップが閉じられた場合はインターバルを停止
            clearInterval(buttonUpdateInterval);
            console.log('集合ポップアップ閉じられたため更新停止');
        }
    }, 1000);
    
    // 初回状態更新
    updateButtonStates();
    
    // ★ 修正：ボタンレイアウトの構築
    topButtonsDiv.appendChild(focusButton);
    topButtonsDiv.appendChild(resetButton);
    
    actionsDiv.appendChild(topButtonsDiv); // 上段：追従＋全体
    actionsDiv.appendChild(navigationButton); // 下段：案内
    
    popupDiv.appendChild(actionsDiv);
    
    // ★ 追加：ポップアップのCSS安定化
    popupDiv.style.cssText = `
        min-width: 200px;
        max-width: 300px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
        line-height: 1.4;
        overflow: visible;
    `;
    
    return popupDiv;
}

// ★ 新規追加：集合地点へのGoogle Maps案内メソッド
openGoogleMapsNavigationToClusterCenter(centerLat, centerLng, participants) {
    const memberNames = participants
        .map(p => (p.participant_name || `参加者${p.participant_id.substring(0, 4)}`).substring(0, 15))
        .join(', ');
    
    const shortMemberNames = memberNames.length > 50 ? 
        memberNames.substring(0, 47) + '...' : 
        memberNames;
    
    const locationName = `グループ集合地点 (${participants.length}人: ${shortMemberNames})`;
    
    // Google Maps URLを構築
    const destination = `${centerLat},${centerLng}`;
    
    // モバイルデバイスかどうかを判定
    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    
    let mapsUrl;
    
    if (isMobile) {
        // モバイルの場合：Google Mapsアプリを優先
        mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${destination}&travelmode=walking`;
    } else {
        // デスクトップの場合：ブラウザ版Google Maps
        mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${destination}&travelmode=walking`;
    }
    
    // 新しいタブ/ウィンドウで開く
    const opened = window.open(mapsUrl, '_blank', 'noopener,noreferrer');
    
    if (opened) {
        console.log(`集合地点への案内を開始: ${locationName}`);
        console.log(`座標: ${centerLat}, ${centerLng}`);
        
        // 通知も表示
        ui.showNotification(
            `${participants.length}人の集合地点への案内を開始しました`,
            'success',
            'fas fa-route'
        );
    } else {
        console.warn('Google Mapsの起動に失敗しました');
        ui.showNotification(
            'Google Mapsの起動に失敗しました',
            'warning',
            'fas fa-exclamation-triangle'
        );
    }
}
// === 新規追加：グループのみ全体表示機能 ===
focusOnGroupOnly(participants) {
    if (!participants || participants.length === 0) return;
    
    // グループ内の全マーカーを取得
    const groupMarkers = participants
        .map(p => this.markers[p.participant_id])
        .filter(marker => marker);

    if (groupMarkers.length === 0) return;

    const group = new L.featureGroup(groupMarkers);
    const bounds = group.getBounds();
    
    if (bounds.isValid()) {
        // グループのみを適切な余白で表示
        this.map.fitBounds(bounds.pad(0.15));
        console.log(`グループのみ全体表示 (${participants.length}人)`);
    }
    
    // 追従はリセット（全体表示のため）
    state.followingParticipantId = null;
    state.followingGroup = null;
    this.stopGroupFollowingTimer();
    state.autoFitEnabled = false; // 自動調整は無効のまま
}
// === 新規追加：グループ追従機能 ===
startGroupFollowing(participants) {
    console.log(`グループ追従開始 - ${participants.length}人のグループ`);
    
    // グループ追従用の特別なIDを設定
    const groupId = `group_${participants.map(p => p.participant_id).sort().join('_').substring(0, 20)}`;
    state.followingParticipantId = groupId;
    state.followingGroup = participants.map(p => p.participant_id);
    
    // ★ 修正：初回フォーカス時も現在の拡大率でグループ中心に移動
    this.followGroupWithCurrentZoom(participants);
    
    // グループ追従タイマーを開始
    this.startGroupFollowingTimer();
    
    ui.showNotification(`${participants.length}人のグループを追従開始`, 'info', 'fas fa-users');
}

// === 新規追加：グループ追従タイマー ===
startGroupFollowingTimer() {
    // 既存のタイマーをクリア
    if (this.groupFollowingTimer) {
        clearInterval(this.groupFollowingTimer);
    }
    
    this.groupFollowingTimer = setInterval(() => {
        // グループ追従中でない場合は停止
        if (!state.followingGroup || state.followingGroup.length === 0) {
            this.stopGroupFollowingTimer();
            return;
        }
        
        // 現在の参加者データからグループメンバーを取得
        const groupMembers = state.participantsData.filter(p => 
            state.followingGroup.includes(p.participant_id) &&
            p.status === 'sharing' &&
            p.latitude !== null && 
            p.longitude !== null &&
            p.latitude !== 999.0 && 
            p.longitude !== 999.0 &&
            !isNaN(p.latitude) && 
            !isNaN(p.longitude)
        );
        
        // グループメンバーが存在する場合のみ追従
        if (groupMembers.length > 0) {
            // ★ 修正：現在の拡大率を維持してグループの中心に移動
            this.followGroupWithCurrentZoom(groupMembers);
        }
    }, 3000); // 3秒間隔で追従
}
// === 新規追加：現在の拡大率でグループ追従 ===
followGroupWithCurrentZoom(participants) {
    if (!participants || participants.length === 0) return;
    
    // グループの中心座標を計算
    const centerLat = participants.reduce((sum, p) => sum + p.latitude, 0) / participants.length;
    const centerLng = participants.reduce((sum, p) => sum + p.longitude, 0) / participants.length;
    
    // 現在の拡大率を維持してグループ中心に移動
    const currentZoom = this.map.getZoom();
    this.map.setView([centerLat, centerLng], currentZoom);
    
    console.log(`グループ追従: 中心(${centerLat.toFixed(6)}, ${centerLng.toFixed(6)}) ズーム${currentZoom}`);
}
// === 新規追加：グループ追従タイマー停止 ===
stopGroupFollowingTimer() {
    if (this.groupFollowingTimer) {
        clearInterval(this.groupFollowingTimer);
        this.groupFollowingTimer = null;
    }
}

// === 新規追加：クラスター全体にフォーカスするメソッド ===
focusOnCluster(participants) {
    if (!participants || participants.length === 0) return;
    
    // クラスター内の全マーカーを取得
    const clusterMarkers = participants
        .map(p => this.markers[p.participant_id])
        .filter(marker => marker);

    const group = new L.featureGroup(clusterMarkers);
    const bounds = group.getBounds();
    if (bounds.isValid()) {
        this.map.fitBounds(bounds.pad(0.2));
    }
    
    // グループ追従用のIDは維持
    // state.followingParticipantId = null; // この行を削除
    state.autoFitEnabled = false;
    console.log(`クラスター全体 (${participants.length}人) を表示`);
}


    removeMarker(participantId) {
        console.log(`マーカーを削除中: ${participantId}`);
        
        this.stopRegularAnimation(participantId);
        
        if (this.markers[participantId]) {
            this.map.removeLayer(this.markers[participantId]);
            delete this.markers[participantId];
        }
        
        if (this.accuracyCircles[participantId]) {
            this.map.removeLayer(this.accuracyCircles[participantId]);
            delete this.accuracyCircles[participantId];
        }
        
        if (this.animationCircles[participantId]) {
            this.map.removeLayer(this.animationCircles[participantId]);
            delete this.animationCircles[participantId];
        }

        // クラスター関連の削除
        Object.keys(this.clusterConnections).forEach(clusterId => {
            if (clusterId.includes(participantId)) {
                this.map.removeLayer(this.clusterConnections[clusterId]);
                delete this.clusterConnections[clusterId];
            }
        });

        Object.keys(this.pulseAnimations).forEach(pulseId => {
            if (pulseId.includes(participantId)) {
                clearInterval(this.pulseAnimations[pulseId].interval);
                if (this.pulseAnimations[pulseId].circle) {
                    this.map.removeLayer(this.pulseAnimations[pulseId].circle);
                }
                delete this.pulseAnimations[pulseId];
            }
        });
    }
    
    removeOwnMarker() {
        console.log('自分のマーカーを削除中:', state.participantId);
        
        this.removeMarker(state.participantId);
        
        // 参加者データからも位置情報を削除
        state.participantsData = state.participantsData.map(p => {
            if (p.participant_id === state.participantId) {
                return {
                    ...p,
                    latitude: null,
                    longitude: null,
                    accuracy: null,
                    status: 'waiting',
                    is_online: true
                };
            }
            return p;
        });
        
        participantManager.updateList(state.participantsData);
    }
    
    processBatchMarkerUpdates() {
        const locations = Array.from(this.markerUpdateQueue.values());
        
        locations.forEach(location => {
            this.updateSingleMarker(location);
        });
        
        // 自動調整
        if (!state.userInteracted && state.autoFitEnabled && !state.followingParticipantId && locations.length > 0) {
            if (locations.length === 1) {
                const loc = locations[0];
                this.map.setView([loc.latitude, loc.longitude], 15);
            } else {
                const group = new L.featureGroup(Object.values(this.markers));
                const bounds = group.getBounds();
                if (bounds.isValid()) {
                    this.map.fitBounds(bounds.pad(0.1));
                }
            }
        }
    }
    
    updateSingleMarker(location) {
    const originalName = location.participant_name || `参加者${location.participant_id.substring(0, 4)}`;
    const name = originalName.substring(0, 30);
    const color = this.getParticipantColor(location.participant_id);
    const isBackground = location.is_background || false;
    const stayMinutes = location.stay_minutes || 0;
    const isInCluster = location.isInCluster || false;
    const clusterSize = location.clusterSize || 1;
    
    // ★ 修正：isOfflineフラグを判定
    const isOffline = location.isOffline || (!location.is_online && location.has_shared_before);
    
    const popupContent = this.createPopupContent(location, name, color, stayMinutes, isBackground, isInCluster, clusterSize);
    
    if (this.markers[location.participant_id]) {
        const marker = this.markers[location.participant_id];
        marker.setLatLng([location.latitude, location.longitude]);
        
        // ★ 修正：isOfflineフラグを渡す
        marker.setIcon(this.createCustomMarker(name, color, isBackground, stayMinutes, isInCluster, clusterSize, 0, isOffline));
        marker.bindPopup(popupContent);
        
        if (state.followingParticipantId === location.participant_id) {
            this.map.setView([location.latitude, location.longitude], this.map.getZoom());
        }
    } else {
        // ★ 修正：新規マーカー作成時もisOfflineフラグを渡す
        const customIcon = this.createCustomMarker(name, color, isBackground, stayMinutes, isInCluster, clusterSize, 0, isOffline);
        const marker = L.marker([location.latitude, location.longitude], {
            icon: customIcon
        })
        .addTo(this.map)
        .bindPopup(popupContent);
        
        // ★ 修正：オフライン参加者はクリック追従を無効化
        if (!isOffline) {
            marker.on('click', () => {
                state.followingParticipantId = location.participant_id;
                const currentLatLng = marker.getLatLng();
                this.map.setView([currentLatLng.lat, currentLatLng.lng], Math.max(this.map.getZoom(), 15));
                console.log(`参加者 ${location.participant_id} の追従を開始`);
            });
        }
        
        this.markers[location.participant_id] = marker;
    }
    
    // ★ 修正：オフライン参加者は精度円とアニメーションを完全無効化
    if (isOffline) {
        // オフライン時は既存のアニメーションを停止・削除
        this.stopRegularAnimation(location.participant_id);
        
        // 精度円を削除
        if (this.accuracyCircles[location.participant_id]) {
            this.map.removeLayer(this.accuracyCircles[location.participant_id]);
            delete this.accuracyCircles[location.participant_id];
        }
        
        // アニメーション円を削除
        if (this.animationCircles[location.participant_id]) {
            this.map.removeLayer(this.animationCircles[location.participant_id]);
            delete this.animationCircles[location.participant_id];
        }
    } else {
        // オンライン参加者のみアニメーション処理
        this.updateAccuracyCircle(location.participant_id, location.latitude, location.longitude, location.accuracy, color);
        this.createRippleAnimation(location.participant_id, location.latitude, location.longitude, color, location.accuracy);
        this.startRegularAnimation(location.participant_id, location.latitude, location.longitude, color, location.accuracy);
    }
}
    
    createPopupContent(location, name, color, stayMinutes, isBackground, isInCluster = false, clusterSize = 1) {
    const popupDiv = document.createElement('div');
    
    const nameDiv = document.createElement('div');
    nameDiv.style.color = color;
    nameDiv.style.fontWeight = 'bold';
    
    // ★ 修正：オフライン状態の表示
    if (location.isOffline || !location.is_online || location.status === 'stopped') {
        nameDiv.innerHTML = `${name} <span style="color: #dc3545; font-size: 12px;">[オフライン]</span>`;
    } else {
        nameDiv.textContent = name;
    }
    popupDiv.appendChild(nameDiv);

    // クラスター情報を表示（オンライン時のみ）
    if (isInCluster && clusterSize > 1 && location.is_online) {
        const clusterDiv = document.createElement('div');
        clusterDiv.style.color = '#dc3545';
        clusterDiv.style.fontWeight = 'bold';
        clusterDiv.style.fontSize = '12px';
        clusterDiv.innerHTML = `<i class="fas fa-users"></i> ${clusterSize}人が近くにいます`;
        popupDiv.appendChild(clusterDiv);
    }
    
    // ★ 修正：最終更新時刻の表示（オフライン対応）
    const timeDiv = document.createElement('div');
    if (location.isOffline || !location.is_online || location.status === 'stopped') {
        // オフライン時は最終確認時刻を表示
        const lastSeenTime = location.last_seen_at || location.last_updated;
        if (lastSeenTime) {
            const lastSeenDate = new Date(lastSeenTime);
            const now = new Date();
            const diffMinutes = Math.floor((now - lastSeenDate) / (1000 * 60));
            
            if (diffMinutes < 60) {
                timeDiv.innerHTML = `<span style="color: #dc3545;">最終確認: ${diffMinutes}分前</span>`;
            } else if (diffMinutes < 1440) { // 24時間以内
                const diffHours = Math.floor(diffMinutes / 60);
                timeDiv.innerHTML = `<span style="color: #dc3545;">最終確認: ${diffHours}時間前</span>`;
            } else {
                const diffDays = Math.floor(diffMinutes / 1440);
                timeDiv.innerHTML = `<span style="color: #dc3545;">最終確認: ${diffDays}日前</span>`;
            }
        } else {
            timeDiv.innerHTML = `<span style="color: #dc3545;">最終確認: 不明</span>`;
        }
    } else {
        // オンライン時は最終更新時刻を表示
        timeDiv.textContent = `最終更新: ${new Date(location.last_updated).toLocaleTimeString()}`;
    }
    popupDiv.appendChild(timeDiv);
    
    // ★ 修正：精度情報の表示（オフライン対応）
    const accuracyDiv = document.createElement('div');
    let accuracyText = '';
    
    if (location.isOffline || !location.is_online || location.status === 'stopped') {
        accuracyText = 'オフライン（最後の位置）';
        accuracyDiv.style.color = '#dc3545';
        accuracyDiv.style.fontStyle = 'italic';
    } else if (location.status === 'waiting') {
        accuracyText = location.participant_id === state.participantId ? '位置共有を開始してください' : '位置共有待ち';
    } else if (!location.accuracy || location.accuracy <= 0) {
        accuracyText = '精度: 不明';
    } else if (location.accuracy > 1000) {
        accuracyText = '精度: 低精度';
    } else {
        accuracyText = `精度: ${Math.round(location.accuracy)}m`;
    }
    
    accuracyDiv.textContent = accuracyText;
    popupDiv.appendChild(accuracyDiv);
    
    // 滞在時間表示（オンライン時のみ）
    if (stayMinutes >= 1 && !location.isOffline && location.is_online) {
        const stayDiv = document.createElement('div');
        stayDiv.style.color = '#ff9800';
        stayDiv.style.fontWeight = 'bold';
        stayDiv.textContent = `${stayMinutes}分滞在中`;
        popupDiv.appendChild(stayDiv);
    }
    
    // バックグラウンド状態表示（オンライン時のみ）
    if (isBackground && location.is_online && !location.isOffline) {
        const backgroundDiv = document.createElement('div');
        backgroundDiv.style.color = '#6c757d';
        backgroundDiv.style.fontStyle = 'italic';
        backgroundDiv.innerHTML = '<i class="fas fa-mobile-alt"></i> バックグラウンド';
        popupDiv.appendChild(backgroundDiv);
    }

    // ★ 新規追加：Google Mapsで案内ボタン
    if (location.latitude !== null && location.longitude !== null && 
        location.latitude !== 999.0 && location.longitude !== 999.0 &&
        !isNaN(location.latitude) && !isNaN(location.longitude)) {
        
        // 少し間隔を空ける
        const spacerDiv = document.createElement('div');
        spacerDiv.style.marginTop = '10px';
        spacerDiv.style.marginBottom = '5px';
        spacerDiv.style.borderTop = '1px solid #eee';
        popupDiv.appendChild(spacerDiv);
        
        // Google Mapsボタン
        const navigationButton = document.createElement('button');
        navigationButton.className = 'btn btn-primary btn-sm';
        navigationButton.style.cssText = `
            width: 100%;
            margin-bottom: 5px;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            font-size: 13px;
            padding: 6px 12px;
            border-radius: 6px;
            transition: all 0.2s ease;
        `;
        
        navigationButton.innerHTML = '<i class="fas fa-route"></i> Google Mapsで案内';
        
        navigationButton.onclick = () => {
            this.openGoogleMapsNavigation(location);
        };
        
        // ホバー効果
        navigationButton.onmouseenter = () => {
            navigationButton.style.transform = 'scale(1.02)';
            navigationButton.style.boxShadow = '0 4px 12px rgba(0,123,255,0.3)';
        };
        
        navigationButton.onmouseleave = () => {
            navigationButton.style.transform = 'scale(1)';
            navigationButton.style.boxShadow = 'none';
        };
        
        popupDiv.appendChild(navigationButton);
        
    }
    
    return popupDiv;
}

// ★ 新規追加：Google Maps案内を開くメソッド
openGoogleMapsNavigation(location) {
    const lat = location.latitude;
    const lng = location.longitude;
    const name = (location.participant_name || `参加者${location.participant_id.substring(0, 4)}`).substring(0, 50);
    
    // Google Maps URLを構築
    const destination = `${lat},${lng}`;
    const label = encodeURIComponent(name);
    
    // モバイルデバイスかどうかを判定
    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    
    let mapsUrl;
    
    if (isMobile) {
        // モバイルの場合：Google Mapsアプリを優先
        mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${destination}&destination_place_id=&travelmode=walking`;
    } else {
        // デスクトップの場合：ブラウザ版Google Maps
        mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${destination}&travelmode=walking`;
    }
    
    // 新しいタブ/ウィンドウで開く
    const opened = window.open(mapsUrl, '_blank', 'noopener,noreferrer');
    
    if (opened) {
        console.log(`Google Maps案内を開始: ${name} (${lat}, ${lng})`);
        // ポップアップを閉じる
        this.map.closePopup();
    } 
}
    
    // createCustomMarkerメソッドを修正（クラスター情報を追加）
    createCustomMarker(name, color, isBackground = false, stayMinutes = 0, isInCluster = false, clusterSize = 1, clusterIndex = 0) {
    const initials = this.getInitials(name);
    
    // ★ 修正：isOfflineパラメータを追加して判定
    // 引数から直接判定するか、locationオブジェクトから判定
    const isOffline = arguments[7] || false; // 新しい引数として追加
    
    // ★ 新規追加：オフライン時の視覚効果
    let offlineStyle = '';
    let offlineIndicator = '';
    let offlineAnimation = '';
    
    if (isOffline) {
        // オフライン時のスタイル（グレースケール＋半透明）
        offlineStyle = `
            background: linear-gradient(135deg, #6c757d, #495057);
            border: 3px solid #adb5bd;
            opacity: 0.75;
            filter: grayscale(50%);
            position: relative;
        `;
        
        // オフライン表示
        offlineIndicator = `
            <div style="
                position: absolute;
                top: -25px;
                left: 50%;
                transform: translateX(-50%);
                background: rgba(220, 53, 69, 0.9);
                color: white;
                font-size: 10px;
                padding: 2px 6px;
                border-radius: 8px;
                white-space: nowrap;
                font-weight: 500;
                border: 1px solid rgba(255, 255, 255, 0.3);
                box-shadow: 0 2px 4px rgba(0,0,0,0.3);
                z-index: 1000;
            ">📴 オフライン</div>
        `;
        
        // オフライン時のフェードアニメーション（修正版）
        offlineAnimation = `
    animation: offlineFade 5s infinite ease-in-out;
`;
    } else {
        // オンライン時のクラスター用の特別なスタイル
        let clusterStyle = '';
        let clusterAnimation = '';
        
        if (isInCluster && clusterSize > 1) {
            // ホログラム風の効果
            const hueRotation = (clusterIndex * 60) % 360;
            clusterStyle = `
                background: linear-gradient(45deg, ${color}, ${this.lightenColor(color, 20)});
                border: 3px solid transparent;
                background-clip: padding-box;
                box-shadow: 
                    0 0 20px rgba(${this.hexToRgb(color)}, 0.6),
                    inset 0 0 20px rgba(255, 255, 255, 0.1);
                position: relative;
                overflow: visible;
            `;
            
            clusterAnimation = `
                animation: clusterGlow 2s infinite alternate, clusterFloat 3s infinite ease-in-out;
            `;
        } else {
            // 通常のオンライン状態
            offlineStyle = `
                background-color: ${color};
                position: relative;
            `;
        }
        
        offlineStyle = clusterStyle || `background-color: ${color}; position: relative;`;
        offlineAnimation = clusterAnimation;
    }

    // バックグラウンド表示（オンライン時のみ）
    let backgroundIndicator = '';
    if (isBackground && !isOffline) {
        backgroundIndicator = `
            <div style="
                position: absolute;
                top: -25px;
                left: 50%;
                transform: translateX(-50%);
                background: rgba(108, 117, 125, 0.9);
                color: white;
                font-size: 10px;
                padding: 2px 6px;
                border-radius: 8px;
                white-space: nowrap;
                font-weight: 500;
                border: 1px solid rgba(255, 255, 255, 0.3);
                box-shadow: 0 2px 4px rgba(0,0,0,0.3);
                z-index: 1000;
            ">バックグラウンド</div>
        `;
    }
    
    // 滞在時間表示（オンライン時のみ）
    let stayTimeIndicator = '';
    if (stayMinutes >= 1 && !isBackground && !isOffline) {
        stayTimeIndicator = `
            <div style="
                position: absolute;
                top: ${isBackground ? '-55px' : '-30px'};
                left: 50%;
                transform: translateX(-50%);
                background: linear-gradient(135deg, #ff9a9e 0%, #fecfef 50%, #fecfef 100%);
                color: #333;
                font-size: 10px;
                padding: 4px 8px;
                border-radius: 12px;
                white-space: nowrap;
                font-weight: 600;
                border: 1px solid rgba(255, 255, 255, 0.3);
                box-shadow: 0 4px 15px rgba(0,0,0,0.2);
                z-index: 1001;
                backdrop-filter: blur(10px);
            ">⏰ ${stayMinutes}分滞在</div>
        `;
    }

    // クラスター情報の表示（オンライン時のみ）
    let clusterIndicator = '';
    if (isInCluster && clusterSize > 1 && !isOffline) {
        clusterIndicator = `
        <div style="
            position: absolute;
            top: -8px;
            right: -8px;
            background: linear-gradient(135deg, #ff6b6b, #ee5a52);
            color: white;
            font-size: 10px;
            padding: 0;
            width: 24px;
            height: 24px;
            border-radius: 50%;
            font-weight: bold;
            display: flex;
            align-items: center;
            justify-content: center;
            border: 2px solid white;
            box-shadow: 0 2px 10px rgba(255, 107, 107, 0.4);
            z-index: 1002;
            animation: bounce 1s infinite;
        ">
            👥${clusterSize}
        </div>
        `;
    }

    // マーカーにキラキラエフェクト（オンライン時のみ）
    let sparkleEffect = '';
    if (isInCluster && !isOffline) {
        sparkleEffect = `
            <div class="sparkle-container" style="
                position: absolute;
                top: -5px;
                left: -5px;
                right: -5px;
                bottom: -5px;
                pointer-events: none;
                z-index: 999;
            ">
                <div class="sparkle" style="position: absolute; top: 10%; left: 20%; animation: sparkle 1.5s infinite;">✨</div>
                <div class="sparkle" style="position: absolute; top: 70%; right: 10%; animation: sparkle 1.8s infinite 0.3s;">⭐</div>
                <div class="sparkle" style="position: absolute; bottom: 20%; left: 60%; animation: sparkle 1.2s infinite 0.6s;">💫</div>
            </div>
        `;
    }
    
    const markerHtml = `
<div class="custom-marker ${isOffline ? 'offline-marker' : ''}" style="
    ${offlineStyle}
    ${offlineAnimation}
    transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
    transform-style: preserve-3d;
">
    ${initials}
    ${offlineIndicator}
    ${backgroundIndicator}
    ${stayTimeIndicator}
    ${clusterIndicator}
    ${sparkleEffect}
</div>
<style>
    @keyframes offlineFade {
        0%, 100% { 
            opacity: 0.6;
        }
        50% { 
            opacity: 0;
        }
    }
    
    @keyframes clusterGlow {
        0% { box-shadow: 0 0 20px rgba(${this.hexToRgb(color)}, 0.6), inset 0 0 20px rgba(255, 255, 255, 0.1); }
        100% { box-shadow: 0 0 30px rgba(${this.hexToRgb(color)}, 0.9), inset 0 0 25px rgba(255, 255, 255, 0.2); }
    }
    @keyframes clusterFloat {
        0%, 100% { transform: translateY(0px) rotateZ(0deg); }
        50% { transform: translateY(-5px) rotateZ(2deg); }
    }
    @keyframes bounce {
        0%, 100% { transform: scale(1); }
        50% { transform: scale(1.1); }
    }
    @keyframes sparkle {
        0%, 100% { opacity: 0; transform: scale(0.5) rotate(0deg); }
        50% { opacity: 1; transform: scale(1) rotate(180deg); }
    }
</style>
`;
    
    return L.divIcon({
        html: markerHtml,
        className: 'custom-div-icon',
        iconSize: [40, 40],
        iconAnchor: [20, 45],
        popupAnchor: [0, -40]
    });
}
    // 色を明るくするヘルパー関数
    lightenColor(hex, percent) {
        const num = parseInt(hex.replace("#", ""), 16);
        const amt = Math.round(2.55 * percent);
        const R = (num >> 16) + amt;
        const G = (num >> 8 & 0x00FF) + amt;
        const B = (num & 0x0000FF) + amt;
        return "#" + (0x1000000 + (R < 255 ? R < 1 ? 0 : R : 255) * 0x10000 +
            (G < 255 ? G < 1 ? 0 : G : 255) * 0x100 +
            (B < 255 ? B < 1 ? 0 : B : 255)).toString(16).slice(1);
    }

    // HEXをRGBに変換
    hexToRgb(hex) {
        const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
        return result ? 
            `${parseInt(result[1], 16)}, ${parseInt(result[2], 16)}, ${parseInt(result[3], 16)}` : 
            '255, 107, 107';
    }
    
    getInitials(name) {
        if (!name) return 'UN';
        const limitedName = name.substring(0, 30);
        return limitedName.substring(0, 2).toUpperCase();
    }
    
    getParticipantColor(participantId) {
        if (!state.participantColors[participantId]) {
            state.participantColors[participantId] = this.getDeterministicColor(participantId);
        }
        return state.participantColors[participantId];
    }
    
    getDeterministicColor(participantId) {
        let hash = 0;
        for (let i = 0; i < participantId.length; i++) {
            const char = participantId.charCodeAt(i);
            hash = ((hash << 5) - hash) + char;
            hash = hash & hash;
        }
        
        const colors = [
            '#FF6B6B', '#4ECDC4', '#45B7D1', '#96CEB4', '#FFEAA7',
            '#DDA0DD', '#FFB6C1', '#20B2AA', '#FF69B4', '#32CD32',
            '#FF4500', '#8A2BE2', '#DC143C', '#00CED1', '#FFD700'
        ];
        
        return colors[Math.abs(hash) % colors.length];
    }
    
    updateAccuracyCircle(participantId, latitude, longitude, accuracy, color) {
    if (!accuracy || accuracy <= 0 || accuracy > 1000) {
        if (this.accuracyCircles[participantId]) {
            this.map.removeLayer(this.accuracyCircles[participantId]);
            delete this.accuracyCircles[participantId];
        }
        return;
    }

    const position = [latitude, longitude];
    
    if (this.accuracyCircles[participantId]) {
        this.accuracyCircles[participantId].setLatLng(position);
        this.accuracyCircles[participantId].setRadius(accuracy);
        
        // ★ 修正：既存の円にもpointer-events無効化を適用
        if (this.accuracyCircles[participantId]._path) {
            this.accuracyCircles[participantId]._path.style.pointerEvents = 'none';
            this.accuracyCircles[participantId]._path.style.zIndex = '-1';
        }
    } else {
        this.accuracyCircles[participantId] = L.circle(position, {
            radius: accuracy,
            color: color,
            fillColor: color,
            fillOpacity: 0.1,
            opacity: 0.3,
            weight: 2,
            // ★ 修正：精度円もマップ操作をブロックしないよう設定
            interactive: false,
            bubblingMouseEvents: false,
            pane: 'overlayPane' // マーカーより下のレイヤーに配置
        }).addTo(this.map);
        
        // ★ 修正：DOMレベルでもpointer-eventsを無効化
        if (this.accuracyCircles[participantId]._path) {
            this.accuracyCircles[participantId]._path.style.pointerEvents = 'none';
            this.accuracyCircles[participantId]._path.style.zIndex = '-1';
        }
    }
}
    
    createRippleAnimation(participantId, latitude, longitude, color, accuracy) {
    if (this.animationCircles[participantId]) {
        this.map.removeLayer(this.animationCircles[participantId]);
        delete this.animationCircles[participantId];
    }
    
    let maxRadius = (!accuracy || accuracy <= 0 || accuracy > 1000) ? 50 : accuracy;
    
    const animationCircle = L.circle([latitude, longitude], {
        radius: 8,
        color: color,
        fillColor: color,
        fillOpacity: 0.3,
        opacity: 0.8,
        weight: 3,
        // ★ 修正：マップ操作をブロックしないよう設定
        interactive: false,
        bubblingMouseEvents: false,
        pane: 'overlayPane' // マーカーより下のレイヤーに配置
    }).addTo(this.map);
    
    // ★ 修正：DOMレベルでもpointer-eventsを無効化
    if (animationCircle._path) {
        animationCircle._path.style.pointerEvents = 'none';
        animationCircle._path.style.zIndex = '-1';
    }
    
    this.animationCircles[participantId] = animationCircle;
    
    const duration = 1500;
    const startTime = Date.now();
    const initialRadius = 8;
    
    const animate = () => {
        const elapsed = Date.now() - startTime;
        const progress = elapsed / duration;
        
        if (progress >= 1) {
            animationCircle.setRadius(maxRadius);
            animationCircle.setStyle({
                opacity: 0.2,
                fillOpacity: 0.05,
                weight: 2
            });
            
            // ★ 修正：アニメーション完了後もpointer-eventsを無効のまま
            if (animationCircle._path) {
                animationCircle._path.style.pointerEvents = 'none';
                animationCircle._path.style.zIndex = '-1';
            }
            return;
        }
        
        const easeOut = 1 - Math.pow(1 - progress, 3);
        const currentRadius = initialRadius + (maxRadius - initialRadius) * easeOut;
        const currentOpacity = 0.8 * (1 - progress * 0.75);
        const currentFillOpacity = 0.3 * (1 - progress * 0.83);
        
        animationCircle.setRadius(currentRadius);
        animationCircle.setStyle({
            opacity: currentOpacity,
            fillOpacity: currentFillOpacity,
            weight: Math.max(2, 3 * (1 - progress * 0.33))
        });
        
        // ★ 修正：アニメーション中も継続的にpointer-eventsを無効化
        if (animationCircle._path) {
            animationCircle._path.style.pointerEvents = 'none';
            animationCircle._path.style.zIndex = '-1';
        }
        
        requestAnimationFrame(animate);
    };
    
    requestAnimationFrame(animate);
}
    
    startRegularAnimation(participantId, latitude, longitude, color, accuracy) {
        if (this.regularAnimationIntervals[participantId]) {
            clearInterval(this.regularAnimationIntervals[participantId]);
        }
        
        this.regularAnimationIntervals[participantId] = setInterval(() => {
            if (this.markers[participantId]) {
                const currentLatLng = this.markers[participantId].getLatLng();
                this.createRippleAnimation(participantId, currentLatLng.lat, currentLatLng.lng, color, accuracy);
            }
        }, 3000);
    }
    
    stopRegularAnimation(participantId) {
        if (this.regularAnimationIntervals[participantId]) {
            clearInterval(this.regularAnimationIntervals[participantId]);
            delete this.regularAnimationIntervals[participantId];
        }
    }
    
    resetAutoFit() {
    state.userInteracted = false;
    state.autoFitEnabled = true;
    state.followingParticipantId = null;
    
    // グループ追従も解除
    if (state.followingGroup) {
        state.followingGroup = null;
        this.stopGroupFollowingTimer();
        console.log('全体表示によりグループ追従を解除');
    }
    
    console.log('マップビューをリセット - 追従解除');
    
    const allLayers = [...Object.values(this.markers), ...Object.values(this.accuracyCircles)];
    
    if (allLayers.length > 0) {
        if (Object.keys(this.markers).length === 1) {
            const marker = Object.values(this.markers)[0];
            const latLng = marker.getLatLng();
            this.map.setView([latLng.lat, latLng.lng], 15);
        } else {
            const group = new L.featureGroup(allLayers);
            const bounds = group.getBounds();
            if (bounds.isValid()) {
                this.map.fitBounds(bounds.pad(0.1));
            }
        }
    }
}
}

// === 参加者管理クラス ===
class ParticipantManager {
    updateList(locations) {
    if (!ui.elements.participantsList) return;
    
    // ★ 修正：自分が退出中の場合は参加者リスト更新をスキップ
    if (state.isLeaving) {
        console.log('退出中のため参加者リスト更新をスキップ');
        return;
    }
    
    
    if (locations.length === 0) {
        const emptyHtml = '<div class="text-center text-muted">参加者がいません</div>';
        if (ui.currentParticipantsHtml !== emptyHtml) {
            ui.elements.participantsList.innerHTML = emptyHtml;
            ui.currentParticipantsHtml = emptyHtml;
        }
        return;
    }
    
    // ★ 修正：自分を除外した参加者リストを作成（退出中の場合）
    const filteredLocations = state.isLeaving ? 
        locations.filter(location => location.participant_id !== state.participantId) : 
        locations;
    
    // 重複参加者を処理
    const processedLocations = this.removeDuplicateParticipants(filteredLocations);
    
    // 新規参加者を順序リストに追加
    processedLocations.forEach(location => {
        if (!state.participantOrder.includes(location.participant_id)) {
            state.participantOrder.push(location.participant_id);
        }
    });
    
    // 退出した参加者を順序リストから削除
    state.participantOrder = state.participantOrder.filter(id => 
        processedLocations.some(location => location.participant_id === id)
    );
    
    state.participantsData = processedLocations;
    this.updateDisplay();
}
    // === 新規追加：重複参加者を除去するメソッド ===
    removeDuplicateParticipants(locations) {
    const nameGroups = new Map();
    
    // 参加者名でグループ化
    locations.forEach(location => {
        const name = (location.participant_name || '').trim().toLowerCase();
        if (!name) return; // 名前が空の場合はスキップ
        
        if (!nameGroups.has(name)) {
            nameGroups.set(name, []);
        }
        nameGroups.get(name).push(location);
    });
    
    const processedLocations = [];
    const removedParticipantIds = [];
    
    // 各名前グループを処理
    nameGroups.forEach((group, name) => {
        if (group.length === 1) {
            // 重複なし
            processedLocations.push(group[0]);
        } else {
            // 重複あり - オンラインの参加者を優先
            console.log(`重複参加者検出: "${name}" (${group.length}人)`);
            
            // 自分が含まれている場合は自分を最優先
            const selfParticipant = group.find(p => p.participant_id === state.participantId);
            if (selfParticipant) {
                processedLocations.push(selfParticipant);
                group.filter(p => p.participant_id !== state.participantId)
                     .forEach(p => removedParticipantIds.push(p.participant_id));
            } else {
                // 自分以外の場合は、オンライン > 共有中 > 最新更新 の順で優先
                const sortedGroup = group.sort((a, b) => {
                    // オンライン状態で比較
                    if (a.is_online !== b.is_online) {
                        return b.is_online ? 1 : -1;
                    }
                    // 共有状態で比較
                    if (a.status !== b.status) {
                        return (b.status === 'sharing') ? 1 : -1;
                    }
                    // 最新更新時刻で比較
                    return new Date(b.last_updated) - new Date(a.last_updated);
                });
                
                // 最優先の参加者を採用
                processedLocations.push(sortedGroup[0]);
                sortedGroup.slice(1).forEach(p => removedParticipantIds.push(p.participant_id));
            }
        }
    });
    
    // 名前が空の参加者も追加（重複チェック対象外）
    locations.filter(location => !(location.participant_name || '').trim())
             .forEach(location => processedLocations.push(location));
    
    // 除去された参加者のマーカーとデータをクリーンアップ
    if (removedParticipantIds.length > 0) {
        console.log('重複により除去する参加者:', removedParticipantIds);
        this.cleanupRemovedParticipants(removedParticipantIds);
        
        // サーバーに削除通知を送信
        this.notifyServerOfRemovedDuplicates(removedParticipantIds);
        
        // ★ 新規追加：削除された参加者の通知を抑制
        this.suppressNotificationsForRemovedParticipants(removedParticipantIds);
    }
    
    return processedLocations;
}
// ★ 新規追加：削除された参加者の通知を抑制するメソッド
suppressNotificationsForRemovedParticipants(removedParticipantIds) {
    // 削除された参加者を前回状態からも除去（通知が表示されないようにする）
    removedParticipantIds.forEach(participantId => {
        if (state.previousParticipantsState.has(participantId)) {
            console.log(`通知抑制のため前回状態から削除: ${participantId}`);
            state.previousParticipantsState.delete(participantId);
        }
    });
    
    // 削除された参加者への参加通知も取り消し
    // if (removedParticipantIds.length > 0) {
    //     ui.showNotification(
    //         `${removedParticipantIds.length}人の重複参加者を整理しました`,
    //         'info',
    //         'fas fa-users-cog',
    //         false // サイレント通知（控えめに表示）
    //     );
    // }
}
    // === ★ 新規追加：サーバーに重複削除を通知 ===
notifyServerOfRemovedDuplicates(removedParticipantIds) {
    if (!wsManager.websocket || wsManager.websocket.readyState !== WebSocket.OPEN) {
        console.warn('WebSocket未接続のため重複削除通知をスキップ');
        return;
    }
    
    const duplicateRemovalData = {
        type: 'duplicate_participants_removed',
        removed_participant_ids: removedParticipantIds,
        reporter_participant_id: state.participantId,
        timestamp: new Date().toISOString(),
        session_id: state.sessionId,
        cleanup_request: true // サーバー側でも削除処理を要求
    };
    
    const sent = wsManager.send(duplicateRemovalData);
    if (sent) {
        console.log(`重複削除通知をサーバーに送信: ${removedParticipantIds.length}人`);
    } else {
        console.warn('重複削除通知の送信に失敗');
    }
}
    // === 新規追加：除去された参加者のクリーンアップ（強化版） ===
cleanupRemovedParticipants(removedParticipantIds) {
    removedParticipantIds.forEach(participantId => {
        console.log(`重複参加者を完全削除: ${participantId}`);
        
        // 1. マーカーとマップ要素を削除
        if (mapManager.markers[participantId]) {
            mapManager.removeMarker(participantId);
        }
        
        // 2. 参加者順序から削除
        const orderIndex = state.participantOrder.indexOf(participantId);
        if (orderIndex !== -1) {
            state.participantOrder.splice(orderIndex, 1);
        }
        
        // 3. 参加者色設定から削除
        if (state.participantColors[participantId]) {
            delete state.participantColors[participantId];
        }
        
        // 4. 以前の状態履歴から削除
        if (state.previousParticipantsState.has(participantId)) {
            state.previousParticipantsState.delete(participantId);
        }
        
        // 5. 追従設定から削除
        if (state.followingParticipantId === participantId) {
            console.log(`追従中の重複参加者削除により追従解除: ${participantId}`);
            state.followingParticipantId = null;
            mapManager.resetAutoFit();
        }
        
        // 6. グループ追従から除外
        if (state.followingGroup && state.followingGroup.includes(participantId)) {
            state.followingGroup = state.followingGroup.filter(id => id !== participantId);
            if (state.followingGroup.length === 0) {
                state.followingGroup = null;
                mapManager.stopGroupFollowingTimer();
                console.log('グループ追従解除（重複参加者除去による）');
            }
        }
        
        // 7. ★ 追加：participantsData から完全除去
        state.participantsData = state.participantsData.filter(p => p.participant_id !== participantId);
        
        // 8. ★ 追加：アニメーション関連のクリーンアップ
        if (mapManager.regularAnimationIntervals[participantId]) {
            clearInterval(mapManager.regularAnimationIntervals[participantId]);
            delete mapManager.regularAnimationIntervals[participantId];
        }
        
        // 9. ★ 追加：クラスター関連のクリーンアップ
        Object.keys(mapManager.clusterConnections).forEach(clusterId => {
            if (clusterId.includes(participantId)) {
                if (mapManager.clusterConnections[clusterId]) {
                    mapManager.map.removeLayer(mapManager.clusterConnections[clusterId]);
                }
                delete mapManager.clusterConnections[clusterId];
            }
        });
        
        // 10. ★ 追加：パルスアニメーションのクリーンアップ
        Object.keys(mapManager.pulseAnimations || {}).forEach(pulseId => {
            if (pulseId.includes(participantId)) {
                if (mapManager.pulseAnimations[pulseId].interval) {
                    clearInterval(mapManager.pulseAnimations[pulseId].interval);
                }
                if (mapManager.pulseAnimations[pulseId].circle) {
                    mapManager.map.removeLayer(mapManager.pulseAnimations[pulseId].circle);
                }
                delete mapManager.pulseAnimations[pulseId];
            }
        });
    });
    
    // ★ 追加：状態を保存して永続化
    state.save();
    
    console.log(`${removedParticipantIds.length}人の重複参加者を完全削除しました`);
}
    updateDisplay() {
        if (!ui.elements.participantsList || state.participantsData.length === 0) return;
        
        ui.elements.participantsList.innerHTML = '';
        
        const sortedLocations = state.participantOrder.map(id => 
            state.participantsData.find(location => location.participant_id === id)
        ).filter(location => location !== undefined);
        
        sortedLocations.forEach(location => {
            const participantDiv = this.createParticipantElement(location);
            ui.elements.participantsList.appendChild(participantDiv);
        });
            // チャット参加者リストも更新
        if (window.chatManager) {
            window.chatManager.updateParticipantsList(state.participantsData);
        }
    }
    
    // === 参加者管理クラス - createParticipantElement メソッドの修正 ===
createParticipantElement(location) {
    const isMe = location.participant_id === state.participantId;
    const isFollowing = state.followingParticipantId === location.participant_id;
    const lastUpdated = new Date(location.last_updated);
    const timeDiff = Math.floor((new Date() - lastUpdated) / 1000);
    
    const canShowFollowing = isFollowing && 
                           location.is_online && 
                           location.status === 'sharing' &&
                           location.latitude !== null && 
                           location.longitude !== null;
    
    const { statusClass, statusText } = this.getParticipantStatus(location, isMe, timeDiff);
    const color = mapManager.getParticipantColor(location.participant_id);
    const originalName = location.participant_name || `参加者${location.participant_id.substring(0, 4)}`;
    const name = originalName.substring(0, 30);
    
    const participantDiv = document.createElement('div');
    participantDiv.className = `participant-item ${canShowFollowing ? 'following-participant' : ''}`;
    
    const statusDot = document.createElement('div');
    statusDot.className = `status-dot ${statusClass}`;
    
    const contentDiv = document.createElement('div');
    contentDiv.className = 'flex-grow-1';
    
    const nameStrong = document.createElement('strong');
    nameStrong.style.color = color;
    nameStrong.textContent = name;
    contentDiv.appendChild(nameStrong);
    
    if (isMe) {
        const selfBadge = document.createElement('span');
        selfBadge.className = 'badge bg-primary ms-1';
        selfBadge.textContent = '自分';
        contentDiv.appendChild(selfBadge);
    }
    
    if (canShowFollowing) {
        const followingBadge = document.createElement('span');
        followingBadge.className = 'badge bg-info ms-1';
        followingBadge.innerHTML = '<i class="fas fa-crosshairs"></i> 追従中';
        contentDiv.appendChild(followingBadge);
    }
    
    contentDiv.appendChild(document.createElement('br'));
    
    const statusSmall = document.createElement('small');
    statusSmall.className = 'text-muted';
    statusSmall.textContent = statusText;
    contentDiv.appendChild(statusSmall);
    
    // === 精度表示の追加 ===
    if (location.status === 'sharing' && location.is_online && 
        location.latitude !== null && location.longitude !== null) {
        
        contentDiv.appendChild(document.createElement('br'));
        
        const accuracySpan = document.createElement('small');
        accuracySpan.className = 'text-muted';
        
        let accuracyText = '';
        let accuracyClass = '';
        
        if (!location.accuracy || location.accuracy <= 0) {
            accuracyText = '精度: 不明';
            accuracyClass = 'text-secondary';
        } else if (location.accuracy <= 20) {
            accuracyText = `精度: ${Math.round(location.accuracy)}m (高精度)`;
            accuracyClass = 'text-success';
        } else if (location.accuracy <= 50) {
            accuracyText = `精度: ${Math.round(location.accuracy)}m (中精度)`;
            accuracyClass = 'text-warning';
        } else if (location.accuracy <= 200) {
            accuracyText = `精度: ${Math.round(location.accuracy)}m (低精度)`;
            accuracyClass = 'text-danger';
        } else {
            accuracyText = `精度: ${Math.round(location.accuracy)}m (非常に低い)`;
            accuracyClass = 'text-danger';
        }
        
        accuracySpan.innerHTML = `<i class="fas fa-bullseye me-1"></i>${accuracyText}`;
        accuracySpan.className = `${accuracyClass} fw-bold`;
        contentDiv.appendChild(accuracySpan);
        
        // 精度アイコンの色も変更
        const icon = accuracySpan.querySelector('i');
        if (icon) {
            icon.className = `fas fa-bullseye me-1 ${accuracyClass}`;
        }
    }
    
    participantDiv.appendChild(statusDot);
    participantDiv.appendChild(contentDiv);
    
    return participantDiv;
}    
    getParticipantStatus(location, isMe, timeDiff) {
    const hasValidLocation = location.latitude !== null && 
                           location.longitude !== null && 
                           location.latitude !== 999.0 && 
                           location.longitude !== 999.0 &&
                           !isNaN(location.latitude) && 
                           !isNaN(location.longitude);
    
    // ★ 修正：リアルタイムオフライン判定を厳密化
    if (location.is_online === false || location.status === 'stopped') {
        // 最終確認時刻から経過時間を計算
        const lastSeenTime = location.last_seen_at || location.last_updated;
        let offlineText = 'オフライン';
        
        if (lastSeenTime) {
            const lastSeenDate = new Date(lastSeenTime);
            const now = new Date();
            const diffMinutes = Math.floor((now - lastSeenDate) / (1000 * 60));
            
            if (diffMinutes < 1) {
                offlineText = 'オフライン（今）';
            } else if (diffMinutes < 60) {
                offlineText = `オフライン (${diffMinutes}分前)`;
            } else if (diffMinutes < 1440) { // 24時間以内
                const diffHours = Math.floor(diffMinutes / 60);
                offlineText = `オフライン (${diffHours}時間前)`;
            } else {
                const diffDays = Math.floor(diffMinutes / 1440);
                offlineText = `オフライン (${diffDays}日前)`;
            }
        }
        
        return {
            statusClass: 'status-offline',
            statusText: offlineText
        };
    }
    
    // 既存のオンライン状態処理...
    if (location.status === 'waiting' && location.is_online === true) {
        return {
            statusClass: 'status-waiting',
            statusText: isMe ? '共有待機中' : '参加中（未共有）'
        };
    } else if (location.status === 'sharing' && hasValidLocation && location.is_online === true) {
        if (location.is_background || timeDiff > 120) {
            return {
                statusClass: 'status-background',
                statusText: 'バックグラウンド'
            };
        } else {
            return {
                statusClass: 'status-online',
                statusText: 'オンライン'
            };
        }
    } else {
        return {
            statusClass: 'status-waiting',
            statusText: isMe ? '状態確認中' : '状態不明'
        };
    }
}
// ★ 新規追加：外部から呼び出し可能な重複処理メソッド
processLocationsForDuplicates(locations) {
    // 退出中の場合は自分を除外
    const filteredLocations = state.isLeaving ? 
        locations.filter(location => location.participant_id !== state.participantId) : 
        locations;
    
    // 重複参加者を処理
    return this.removeDuplicateParticipants(filteredLocations);
}

// ★ 新規追加：処理済みデータでリストを更新するメソッド
updateListAfterProcessing(processedLocations) {
    if (!ui.elements.participantsList) return;
    
    if (processedLocations.length === 0) {
        const emptyHtml = '<div class="text-center text-muted">参加者がいません</div>';
        if (ui.currentParticipantsHtml !== emptyHtml) {
            ui.elements.participantsList.innerHTML = emptyHtml;
            ui.currentParticipantsHtml = emptyHtml;
        }
        return;
    }
    
    // 新規参加者を順序リストに追加
    processedLocations.forEach(location => {
        if (!state.participantOrder.includes(location.participant_id)) {
            state.participantOrder.push(location.participant_id);
        }
    });
    
    // 退出した参加者を順序リストから削除
    state.participantOrder = state.participantOrder.filter(id => 
        processedLocations.some(location => location.participant_id === id)
    );
    
    state.participantsData = processedLocations;
    this.updateDisplay();
}
}

// === セッション管理クラス ===
class SessionManager {
    handleExpired() {
        state.sessionExpired = true;
        locationManager.stopSharing();
        state.clear();
        
        if (ui.elements.sessionStatus) {
            ui.elements.sessionStatus.innerHTML = '<span class="badge bg-danger">期限切れ</span>';
        }
        
        ui.updateStatus('location', 'error', 'セッションが期限切れです');
        
        const modal = new bootstrap.Modal(document.getElementById('session-expired-modal'));
        modal.show();
    }
    
    leave() {
    if (confirm('セッションから退出しますか？')) {
        console.log('セッション退出処理開始');
        
        // ★ 修正：退出フラグを設定（重複通知を防ぐ）
        state.isLeaving = true;
        state.sessionExpired = true;
        
        // ★ 追加：即座に自分のマーカーを削除
        if (mapManager.markers[state.participantId]) {
            mapManager.removeMarker(state.participantId);
        }
        
        // ★ 追加：自分を参加者リストから除外
        state.participantsData = state.participantsData.filter(p => p.participant_id !== state.participantId);
        state.previousParticipantsState.delete(state.participantId);
        participantManager.updateDisplay();
        
        // 位置情報共有を停止
        locationManager.stopSharing();
        
        // 退出通知を送信
        const leaveData = {
            type: 'leave',
            participant_id: state.participantId,
            participant_name: state.getParticipantName(),
            session_id: state.sessionId,
            timestamp: new Date().toISOString(),
            final_leave: true
        };
        
        // WebSocket経由で退出通知を送信
        if (wsManager.websocket && wsManager.websocket.readyState === WebSocket.OPEN) {
            wsManager.send(leaveData);
            console.log('退出通知を送信しました');
            
            // ★ 修正：送信後にWebSocket接続を即座に閉じる

                if (wsManager.websocket) {
                    wsManager.websocket.onclose = null; // 再接続を防ぐ
                    wsManager.websocket.close(1000, 'user_leave');
                    wsManager.websocket = null;
                }
                // 状態をクリア
                state.clear();
                // ページを移動
                window.location.href = '/';

        } else {
            // WebSocket接続がない場合は即座に終了処理
            state.clear();
            window.location.href = '/';
        }
    }
}

    // ★ 新規追加：最終退出処理
    finalizeLeave() {
        console.log('最終退出処理を実行');
        
        // 状態をクリア
        state.clear();
        
        // WebSocket接続を閉じる
        if (wsManager.websocket) {
            wsManager.websocket.onclose = null; // 再接続を防ぐ
            wsManager.websocket.close(1000, 'user_leave'); // 正常終了コード
            wsManager.websocket = null;
        }
        
        // ページを移動
        window.location.href = '/';
    }
}

// === バックグラウンド管理クラス ===
class BackgroundManager {
    constructor() {
        this.backgroundStateTimeout = null;
        this.isPageUnloading = false;
        this.foregroundRestoreTimeout = null; // 追加
        this.setupVisibilityHandlers();
    }
    
    setupVisibilityHandlers() {
        // 可視性変更の即座検出
        document.addEventListener('visibilitychange', () => {
            const wasInBackground = state.isInBackground;
            const newBackgroundState = document.hidden;
            
            console.log(`可視性変更検出: ${wasInBackground ? 'BG' : 'FG'} → ${newBackgroundState ? 'BG' : 'FG'}`);
            
            // 全てのタイムアウトをクリア
            if (this.backgroundStateTimeout) {
                clearTimeout(this.backgroundStateTimeout);
                this.backgroundStateTimeout = null;
            }
            if (this.foregroundRestoreTimeout) {
                clearTimeout(this.foregroundRestoreTimeout);
                this.foregroundRestoreTimeout = null;
            }
            
            // 即座に状態変更
            if (newBackgroundState && !wasInBackground) {
                console.log('バックグラウンドへの即座移行');
                this.handleTransition(true);
            } else if (!newBackgroundState && wasInBackground) {
                console.log('フォアグラウンドへの即座復帰 - 最優先処理');
                this.isPageUnloading = false; // 確実にリセット
                this.handleImmediateForegroundReturn(); // 即座復帰専用メソッド
            }
        });
        
        // ページフォーカス喪失（即座検出）
        window.addEventListener('blur', () => {
            if (!state.isInBackground && !this.isPageUnloading) {
                console.log('ウィンドウブラー検出 - 即座にバックグラウンド移行');
                this.handleTransition(true);
            }
        });
        
        // ページフォーカス復帰 - 最優先処理
        window.addEventListener('focus', () => {
            console.log('ウィンドウフォーカス復帰検出 - 即座復帰開始');
            if (state.isInBackground && !this.isPageUnloading) {
                this.isPageUnloading = false;
                this.handleImmediateForegroundReturn(); // 即座復帰
            }
        });
        
        // モバイル向け：pagehide の即座検出
        window.addEventListener('pagehide', (e) => {
            console.log('ページ非表示検出 - 即座にバックグラウンド移行', { persisted: e.persisted });
            this.isPageUnloading = true;
            if (!state.isInBackground) {
                this.handleTransition(true);
            }
        });
        
        // モバイル向け：pageshow の復帰検出 - 最優先処理
        window.addEventListener('pageshow', (e) => {
            console.log('ページ表示復帰検出 - 即座復帰開始', { persisted: e.persisted });
            if (e.persisted && state.isInBackground) {
                this.isPageUnloading = false;
                this.handleImmediateForegroundReturn(); // 即座復帰
            }
        });
        
        // beforeunload での事前通知（即座実行）
        window.addEventListener('beforeunload', () => {
            console.log('ページ離脱開始 - 即座にバックグラウンド移行');
            this.isPageUnloading = true;
            if (!state.isInBackground) {
                this.handleTransition(true);
            }
        });
    }
    
    // 新規追加：フォアグラウンド即座復帰専用メソッド
    handleImmediateForegroundReturn() {
        console.log('=== フォアグラウンド即座復帰処理開始 ===');
        
        // 状態を即座にフォアグラウンドに変更
        const wasInBackground = state.isInBackground;
        state.isInBackground = false;
        
        // UI を即座に更新
        ui.updateStatus('visibility', 'active', 'アクティブ');
        locationManager.updateLocationStatus();
        
        // WebSocket関連の即座処理
        wsManager.stopBackgroundKeepAlive();
        state.backgroundReconnectAttempts = 0;
        
        // WebSocket再接続または状態通知を即座実行
        if (!wsManager.websocket || wsManager.websocket.readyState !== WebSocket.OPEN) {
            console.log('フォアグラウンド復帰：WebSocket即座再接続');
            wsManager.init();
        } else {
            console.log('フォアグラウンド復帰：即座状態通知送信');
            this.sendImmediateForegroundUpdate();
        }
        
        // 位置共有の即座復元（遅延なし）
        this.restoreLocationSharingImmediate();
        
        console.log(`=== フォアグラウンド即座復帰完了: ${wasInBackground ? 'BG' : 'FG'} → FG ===`);
    }
    
    // 新規追加：即座フォアグラウンド状態通知
    sendImmediateForegroundUpdate() {
        const statusData = {
            type: 'immediate_foreground_return', // 新しいタイプ
            participant_id: state.participantId,
            participant_name: state.getParticipantName(),
            is_background: false,
            has_position: !!state.lastKnownPosition,
            is_sharing: state.isSharing,
            is_mobile: wsManager.isMobileDevice(),
            page_returning: true,
            immediate_transition: true,
            priority_update: true, // 最優先フラグ
            timestamp: new Date().toISOString()
        };
        
        const sent = wsManager.send(statusData);
        console.log(`即座フォアグラウンド復帰通知送信: ${sent ? '成功' : '失敗'}`);
        
        // 送信失敗時の再試行
        if (!sent) {
            setTimeout(() => {
                if (wsManager.websocket && wsManager.websocket.readyState === WebSocket.OPEN) {
                    wsManager.send(statusData);
                    console.log('フォアグラウンド復帰通知を再送信');
                }
            }, 100);
        }
    }
    
    // 新規追加：位置共有の即座復元
    handleTransition(toBackground) {
        if (this.isPageUnloading && !toBackground) {
            console.log('ページ閉じ中のため、フォアグラウンド復帰をスキップ');
            return;
        }
        
        const wasInBackground = state.isInBackground;
        state.isInBackground = toBackground;
        
        console.log(`バックグラウンド状態変更: ${wasInBackground ? 'BG' : 'FG'} → ${toBackground ? 'BG' : 'FG'}`);
        
        if (toBackground) {
            ui.updateStatus('visibility', 'background', 'バックグラウンド');
            locationManager.updateLocationStatus();
            wsManager.startBackgroundKeepAlive();
            this.sendBackgroundStatusUpdate(true, this.isPageUnloading);
        } else {
            // この部分は handleImmediateForegroundReturn に移動済み
            // 通常のフォアグラウンド復帰はそちらで処理
            console.log('通常のフォアグラウンド復帰は即座復帰メソッドで処理済み');
        }
    }

    handleTransition(toBackground) {
        if (this.isPageUnloading && !toBackground) {
            console.log('ページ閉じ中のため、フォアグラウンド復帰をスキップ');
            return;
        }
        
        const wasInBackground = state.isInBackground;
        state.isInBackground = toBackground;
        
        console.log(`バックグラウンド状態変更: ${wasInBackground ? 'BG' : 'FG'} → ${toBackground ? 'BG' : 'FG'}`);
        
        if (toBackground) {
            ui.updateStatus('visibility', 'background', 'バックグラウンド');
            locationManager.updateLocationStatus();
            wsManager.startBackgroundKeepAlive();
            this.sendBackgroundStatusUpdate(true, this.isPageUnloading);
        } else {
            ui.updateStatus('visibility', 'active', 'アクティブ');
            locationManager.updateLocationStatus();
            wsManager.stopBackgroundKeepAlive();
            state.backgroundReconnectAttempts = 0;
            
            if (!wsManager.websocket || wsManager.websocket.readyState !== WebSocket.OPEN) {
                console.log('フォアグラウンド復帰時にWebSocket再接続');
                wsManager.init();
            } else {
                this.sendBackgroundStatusUpdate(false, false);
            }
            
            // 共有状態の自動復元
            const savedState = state.load();
            if (savedState && savedState.isSharing && !state.isSharing && !state.sessionExpired) {
                console.log('フォアグラウンド復帰時に位置共有を自動復元');
                setTimeout(() => {
                    locationManager.startSharing();
                }, 1000);
            }
        }
    }
    
    sendBackgroundStatusUpdate(isBackground, isPageUnloading = false) {
        const statusData = {
            type: 'background_status_update',
            participant_id: state.participantId,
            participant_name: state.getParticipantName(),
            is_background: isBackground,
            has_position: !!state.lastKnownPosition,
            is_sharing: state.isSharing,
            is_mobile: wsManager.isMobileDevice(),
            page_unloading: isPageUnloading,
            maintain_active: isPageUnloading,
            timestamp: new Date().toISOString(),
            immediate_transition: true
        };
        
        const sent = wsManager.send(statusData);
        console.log(`バックグラウンド状態更新を送信: ${isBackground ? 'BG' : 'FG'} (unloading: ${isPageUnloading}) - ${sent ? '成功' : '失敗'}`);
        
        // sendBeacon を使用した確実な送信（ページ閉じ時）
        if (isPageUnloading && navigator.sendBeacon) {
            try {
                const beaconData = new Blob([JSON.stringify({
                    session_id: state.sessionId,
                    participant_id: state.participantId,
                    action: 'background_transition',
                    timestamp: new Date().toISOString(),
                    immediate: true
                })], { type: 'application/json' });
                
                navigator.sendBeacon('/api/background-status/', beaconData);
                console.log('sendBeacon でバックグラウンド状態を送信');
            } catch (error) {
                console.warn('sendBeacon failed:', error);
            }
        }
    }
}

// === イベントハンドラー管理クラス ===
class EventHandlerManager {
    constructor() {
        this.setupEventListeners();
    }
    
    setupEventListeners() {
        // 共有ボタン
        if (ui.elements.toggleSharing) {
            ui.addEventListener(ui.elements.toggleSharing, 'click', () => {
                if (state.isSharing) {
                    locationManager.stopSharing();
                } else {
                    const modal = new bootstrap.Modal(document.getElementById('permission-modal'));
                    modal.show();
                }
            });
        }
        
        // ビューリセットボタン
        const resetViewBtn = document.getElementById('reset-view');
        if (resetViewBtn) {
            ui.addEventListener(resetViewBtn, 'click', () => mapManager.resetAutoFit());
        }
        
        // セッション退出ボタン
        const leaveSessionBtn = document.getElementById('leave-session');
        if (leaveSessionBtn) {
            ui.addEventListener(leaveSessionBtn, 'click', () => sessionManager.leave());
        }
        
        // 位置情報許可ボタン
        const requestLocationBtn = document.getElementById('request-location');
        if (requestLocationBtn) {
            ui.addEventListener(requestLocationBtn, 'click', () => {
                const modal = bootstrap.Modal.getInstance(document.getElementById('permission-modal'));
                if (modal) modal.hide();
                locationManager.startSharing();
            });
        }
        
        // 名前変更リスナー
        this.setupNameChangeListener();
    }
    
    setupNameChangeListener() {
        if (ui.elements.participantName) {
            let nameUpdateTimeout;
            let nameValidationTimeout;
            
            ui.addEventListener(ui.elements.participantName, 'input', function() {
                let newName = this.value.trim();
                if (newName.length > 30) {
                    newName = newName.substring(0, 30);
                    this.value = newName;
                }
                
                // リアルタイム重複チェック（入力中）
                clearTimeout(nameValidationTimeout);
                nameValidationTimeout = setTimeout(() => {
                    eventHandlerManager.validateNameDuplicate(newName, this);
                }, 300);
                
                // 自分のマーカー即座更新
                if (mapManager.markers[state.participantId]) {
                    const color = mapManager.getParticipantColor(state.participantId);
                    const customIcon = mapManager.createCustomMarker(
                        newName || `参加者${state.participantId.substring(0, 4)}`, 
                        color, 
                        state.isInBackground
                    );
                    mapManager.markers[state.participantId].setIcon(customIcon);
                }
                
                state.save();
                
                clearTimeout(nameUpdateTimeout);
                nameUpdateTimeout = setTimeout(() => {
                    // 最終的な名前更新送信前にもチェック
                    eventHandlerManager.sendNameUpdateIfValid(newName);
                }, 800);
            });
            
            // フォーカス離脱時の最終チェック
            ui.addEventListener(ui.elements.participantName, 'blur', function() {
                const finalName = this.value.trim();
                if (finalName) {
                    eventHandlerManager.validateAndUpdateName(finalName, this);
                }
            });
        }
    }
    // === 新規追加：名前重複チェック ===
    validateNameDuplicate(newName, inputElement) {
        if (!newName) {
            this.clearNameValidation(inputElement);
            return;
        }
        
        const normalizedNewName = newName.toLowerCase();
        
        // 現在の参加者リストから自分以外で同じ名前をチェック
        const isDuplicate = state.participantsData.some(participant => {
            const participantName = (participant.participant_name || '').trim().toLowerCase();
            return participant.participant_id !== state.participantId && 
                   participantName === normalizedNewName &&
                   participant.is_online; // オンラインの参加者のみチェック
        });
        
        if (isDuplicate) {
            this.showNameDuplicateWarning(inputElement, newName);
        } else {
            this.clearNameValidation(inputElement);
        }
    }
    
    // === 新規追加：重複警告表示 ===
    showNameDuplicateWarning(inputElement, duplicateName) {
        // 既存の警告を削除
        this.clearNameValidation(inputElement);
        
        // 入力欄のスタイルを警告色に
        inputElement.classList.add('is-invalid');
        
        // 警告メッセージを作成
        const warningDiv = document.createElement('div');
        warningDiv.className = 'invalid-feedback name-duplicate-warning';
        warningDiv.innerHTML = `
            <i class="fas fa-exclamation-triangle"></i> 
            「${duplicateName.substring(0, 20)}」は既に使用されています
        `;
        
        // 入力欄の後に警告を挿入
        inputElement.parentNode.insertBefore(warningDiv, inputElement.nextSibling);
        
        // グローバル通知も表示
        ui.showNotification(
            `名前「${duplicateName.substring(0, 20)}」は既に使用されています`, 
            'warning', 
            'fas fa-user-times',
            false
        );
    }
    
    // === 新規追加：名前検証クリア ===
    clearNameValidation(inputElement) {
        inputElement.classList.remove('is-invalid', 'is-valid');
        
        // 既存の警告メッセージを削除
        const existingWarning = inputElement.parentNode.querySelector('.name-duplicate-warning');
        if (existingWarning) {
            existingWarning.remove();
        }
    }
    
    // === 新規追加：有効な名前の場合のみ送信 ===
    sendNameUpdateIfValid(newName) {
        if (!newName) return;
        
        const normalizedNewName = newName.toLowerCase();
        
        // 最終重複チェック
        const isDuplicate = state.participantsData.some(participant => {
            const participantName = (participant.participant_name || '').trim().toLowerCase();
            return participant.participant_id !== state.participantId && 
                   participantName === normalizedNewName &&
                   participant.is_online;
        });
        
        if (isDuplicate) {
            console.log(`名前送信をブロック: "${newName}" は重複しています`);
            
            // 入力欄に警告を再表示
            if (ui.elements.participantName) {
                this.showNameDuplicateWarning(ui.elements.participantName, newName);
            }
            return;
        }
        
        // 重複なしの場合は送信
        const nameUpdateData = {
            type: 'name_update',
            participant_id: state.participantId,
            participant_name: newName,
            check_duplicate: true, // サーバー側でも重複チェックを要求
            timestamp: new Date().toISOString()
        };
        
        const sent = wsManager.send(nameUpdateData);
        if (sent) {
            console.log(`名前更新を送信: "${newName}"`);
            
            // 成功時のスタイル
            if (ui.elements.participantName) {
                ui.elements.participantName.classList.remove('is-invalid');
                ui.elements.participantName.classList.add('is-valid');
                
                setTimeout(() => {
                    if (ui.elements.participantName) {
                        ui.elements.participantName.classList.remove('is-valid');
                    }
                }, 2000);
            }
        }
    }
    
    // === 新規追加：名前検証と更新 ===
    validateAndUpdateName(finalName, inputElement) {
        const normalizedFinalName = finalName.toLowerCase();
        
        const isDuplicate = state.participantsData.some(participant => {
            const participantName = (participant.participant_name || '').trim().toLowerCase();
            return participant.participant_id !== state.participantId && 
                   participantName === normalizedFinalName &&
                   participant.is_online;
        });
        
        if (isDuplicate) {
            // 重複の場合、一意な名前を提案
            const suggestedName = this.generateUniqueName(finalName);
            
            const confirmChange = confirm(
                `「${finalName}」は既に使用されています。\n` +
                `「${suggestedName}」に変更しますか？\n\n` +
                `キャンセルすると元の名前に戻ります。`
            );
            
            if (confirmChange) {
                inputElement.value = suggestedName;
                this.sendNameUpdateIfValid(suggestedName);
                ui.showNotification(`名前を「${suggestedName}」に変更しました`, 'success');
            } else {
                // 元の名前に戻す
                const currentName = state.participantsData.find(p => p.participant_id === state.participantId)?.participant_name || '';
                inputElement.value = currentName;
                this.clearNameValidation(inputElement);
            }
        } else {
            // 重複なしの場合
            this.sendNameUpdateIfValid(finalName);
        }
    }
    
    // === 新規追加：一意な名前を生成 ===
    generateUniqueName(baseName) {
        let counter = 1;
        let suggestedName = `${baseName}${counter}`;
        
        while (counter < 100) { // 無限ループ防止
            const normalizedSuggested = suggestedName.toLowerCase();
            
            const exists = state.participantsData.some(participant => {
                const participantName = (participant.participant_name || '').trim().toLowerCase();
                return participant.participant_id !== state.participantId && 
                       participantName === normalizedSuggested &&
                       participant.is_online;
            });
            
            if (!exists) {
                return suggestedName.substring(0, 30); // 長さ制限
            }
            
            counter++;
            suggestedName = `${baseName}${counter}`;
        }
        
        // 最終手段：ランダム数字を追加
        const randomSuffix = Math.floor(Math.random() * 1000);
        return `${baseName}${randomSuffix}`.substring(0, 30);
    }
}

// === アプリケーション初期化と制御 ===
class LocationSharingApp {
    constructor() {
        this.initializeComponents();
        this.setupPeriodicTasks();
        this.setupPageUnloadHandler();
    }
    
    initializeComponents() {
        // グローバルインスタンスを作成
        window.state = new LocationSharingState();
        window.ui = new UIManager();
        window.wsManager = new WebSocketManager();
        window.messageHandler = new MessageHandler();
        window.locationManager = new LocationManager();
        window.mapManager = new MapManager();
        window.participantManager = new ParticipantManager();
        window.sessionManager = new SessionManager();
        window.backgroundManager = new BackgroundManager();
        window.eventHandlerManager = new EventHandlerManager();
        
        // 短縮参照を作成
        window.state = state;
        window.ui = ui;
        window.wsManager = wsManager;
        window.messageHandler = messageHandler;
        window.locationManager = locationManager;
        window.mapManager = mapManager;
        window.participantManager = participantManager;
        window.sessionManager = sessionManager;
        window.backgroundManager = backgroundManager;
        
        console.log('アプリケーションコンポーネント初期化完了');
    }
    
    async init() {
        console.log('アプリケーション初期化開始');
        
        // マップを初期化
        mapManager.init();
        
        // 保存された状態を復元
        this.restoreSessionState();
        
        // 参加者リストを初期状態に設定
        if (ui.elements.participantsList) {
            ui.elements.participantsList.innerHTML = '<div class="text-center text-muted">参加者情報を読み込み中...</div>';
        }
        
        // WebSocket接続を開始（少し遅らせて安定化）
        setTimeout(() => wsManager.init(), 1000);
        
        // 初期ステータス更新
        ui.updateCountdown();
        ui.updateStatus('visibility', 'active', 'アクティブ');
        
        console.log('アプリケーション初期化完了');
    }
    
    restoreSessionState() {
        console.log('セッション状態を復元中...');
        
        const savedState = state.load();
        if (!savedState) {
            console.log('復元する状態がありません');
            return;
        }
        
        // 名前の復元
        if (savedState.participantName && ui.elements.participantName) {
            ui.elements.participantName.value = savedState.participantName;
            console.log('参加者名を復元:', savedState.participantName);
        }
        
        // 位置情報の復元
        if (savedState.lastPosition) {
            state.lastKnownPosition = {
                coords: {
                    latitude: savedState.lastPosition.latitude,
                    longitude: savedState.lastPosition.longitude,
                    accuracy: savedState.lastPosition.accuracy
                },
                timestamp: savedState.lastPosition.timestamp
            };
            console.log('最後の位置情報を復元');
        }
        
        // 共有状態の復元
        if (savedState.isSharing) {
            const timeSinceSharing = Date.now() - (savedState.savedAt || 0);
            if (timeSinceSharing < CONFIG.POSITION_CACHE_DURATION) {
                console.log('位置共有状態を復元中...');
                
                setTimeout(() => {
                    if (!state.isSharing && !state.sessionExpired) {
                        console.log('自動的に位置共有を再開');
                        ui.showNotification('前回の共有状態を復元しました', 'info');
                        locationManager.startSharing();
                    }
                }, 1500);
            } else {
                console.log('共有状態が古いため復元しません');
                state.clear();
            }
        }
    }
    
    setupPeriodicTasks() {
        // カウントダウン更新
        setInterval(() => ui.updateCountdown(), 1000);
        
        // 参加者表示更新
        setInterval(() => participantManager.updateDisplay(), CONFIG.PARTICIPANTS_UPDATE);
        
        // 定期的な状態保存
        setInterval(() => {
            if (state.isSharing) {
                state.save();
            }
        }, 30000);
    }
    
    // === アプリケーション初期化と制御 - setupPageUnloadHandler メソッドの修正 ===
setupPageUnloadHandler() {
    // beforeunload は BackgroundManager で処理されるので、ここでは WebSocket の適切な終了のみ行う
    window.addEventListener('beforeunload', (e) => {
        console.log('App: ページ離脱前の処理');
        
        // WebSocket接続を適切に閉じる
        if (wsManager.websocket && wsManager.websocket.readyState === WebSocket.OPEN) {
            try {
                // 正常終了コードで閉じる
                wsManager.websocket.close(1000, 'page_unload');
                console.log('WebSocket を正常終了');
            } catch (error) {
                console.warn('WebSocket close error:', error);
            }
        }
        
        // クリーンアップ
        ui.cleanup();
    });
    
    // unload でも念のため処理
    window.addEventListener('unload', () => {
        console.log('App: ページ閉じ完了処理');
        
        if (wsManager.websocket) {
            try {
                wsManager.websocket.close(1000, 'page_unload');
            } catch (error) {
                console.warn('Final WebSocket close error:', error);
            }
        }
    });
    
    // pagehide - モバイルやタブ切り替え対応
    window.addEventListener('pagehide', (e) => {
        console.log('App: ページ非表示処理', { persisted: e.persisted });
        
        if (wsManager.websocket && wsManager.websocket.readyState === WebSocket.OPEN) {
            try {
                wsManager.websocket.close(1000, 'page_unload');
            } catch (error) {
                console.warn('Pagehide WebSocket close error:', error);
            }
        }
    });
}
}

// === ユーティリティ関数 ===
function requestLocation() {
    const modal = bootstrap.Modal.getInstance(document.getElementById('permission-modal'));
    if (modal) modal.hide();
    locationManager.startSharing();
}

function goToHome() {
    window.location.href = '/';
}

// === データ整合性とセキュリティ ===
function validateData() {
    const data = window.djangoData;
    
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    
    if (!uuidRegex.test(data.sessionId)) {
        console.error('Invalid session ID format');
        window.location.href = '/';
        return false;
    }
    
    if (!uuidRegex.test(data.participantId)) {
        console.error('Invalid participant ID format');
        window.location.href = '/';
        return false;
    }
    
    const expiresDate = new Date(data.expiresAt);
    if (isNaN(expiresDate.getTime())) {
        console.error('Invalid expires date format');
        window.location.href = '/';
        return false;
    }
    
    if (expiresDate <= new Date()) {
        console.warn('Session already expired');
        const modal = document.getElementById('session-expired-modal');
        if (modal) {
            const bsModal = new bootstrap.Modal(modal);
            bsModal.show();
        }
        return false;
    }
    
    return true;
}


// === チャット管理クラス ===
class ChatManager {
    constructor() {
        this.isOpen = false;
        this.unreadCount = 0;
        this.privateUnreadCounts = new Map();
        this.messages = [];
        this.typingUsers = new Set();
        this.typingTimeout = null;
        this.lastMessageId = null;
        this.isTyping = false;
        this.currentRecipient = null;
        this.chatHistory = new Map(); // 各チャットの履歴を分離して保持
        
        this.initializeElements();
        this.setupEventHandlers();
    }
    
    initializeElements() {
        this.elements = {
            chatToggle: document.getElementById('chat-toggle'),
            chatModal: document.getElementById('chat-modal'),
            chatMessages: document.getElementById('chat-messages'),
            chatInput: document.getElementById('chat-input'),
            chatSendBtn: document.getElementById('chat-send-btn'),
            participantsList: document.getElementById('chat-participants-list'),
            participantsCount: document.getElementById('chat-participants-count'),
            notificationBadge: document.getElementById('chat-notification-badge'),
            unreadCount: document.getElementById('unread-count'),
            typingIndicator: document.getElementById('typing-indicator'),
            messagesContainer: document.getElementById('chat-messages-container'),
            recipientHeader: document.getElementById('chat-recipient-header'),
            currentRecipientName: document.getElementById('current-recipient-name'),
            currentRecipientStatus: document.getElementById('current-recipient-status'),
            backToGroupBtn: document.getElementById('back-to-group-chat')
        };
    }
    
    setupEventHandlers() {
        // 既存のイベントハンドラー
        this.elements.chatToggle.addEventListener('click', () => this.toggleChat());
        this.elements.chatSendBtn.addEventListener('click', () => this.sendMessage());
        this.elements.chatInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                this.sendMessage();
            }
        });
        
        // 新規追加: グループチャットに戻るボタン
        this.elements.backToGroupBtn.addEventListener('click', () => this.switchToGroupChat());
        
        this.elements.chatInput.addEventListener('input', () => this.handleTyping());
        this.elements.chatInput.addEventListener('blur', () => this.stopTyping());
        
        this.elements.chatModal.addEventListener('show.bs.modal', () => {
            this.isOpen = true;
            this.clearUnreadCount();
            this.requestChatHistory();
            setTimeout(() => this.elements.chatInput.focus(), 300);
        });
        
        this.elements.chatModal.addEventListener('hide.bs.modal', () => {
            this.isOpen = false;
            this.stopTyping();
        });
    }
        // 新規追加: チャット相手選択
    selectChatRecipient(participantId, participantName) {
        this.currentRecipient = participantId;
        
        // ヘッダー表示を更新
        if (participantId) {
            this.elements.recipientHeader.style.display = 'block';
            this.elements.currentRecipientName.textContent = participantName;
            this.elements.currentRecipientStatus.textContent = '個人チャット';
            this.elements.chatInput.placeholder = `${participantName}にメッセージを送信...`;
        } else {
            this.elements.recipientHeader.style.display = 'none';
            this.elements.chatInput.placeholder = 'メッセージを入力...';
        }
        
        // 該当するチャット履歴を表示
        this.displayChatHistory();
        
        // 未読カウントをクリア
        if (participantId) {
            this.clearPrivateUnreadCount(participantId);
        }
        
        // 参加者リストの選択状態を更新
        this.updateParticipantSelection();
    }
    
    // 新規追加: グループチャットに切り替え
    switchToGroupChat() {
        this.selectChatRecipient(null, null);
    }
    
    toggleChat() {
        const modal = new bootstrap.Modal(this.elements.chatModal);
        if (this.isOpen) {
            modal.hide();
        } else {
            modal.show();
        }
    }
    
    sendMessage() {
        const messageText = this.elements.chatInput.value.trim();
        if (!messageText) return;
        
        if (!state.participantId) {
            this.showError('参加者IDが設定されていません');
            return;
        }
        
        const messageId = this.generateMessageId();
        const messageData = {
            type: 'chat_message',
            participant_id: state.participantId,
            participant_name: state.getParticipantName(),
            message: messageText,
            timestamp: new Date().toISOString(),
            message_id: messageId,
            recipient_id: this.currentRecipient,
            message_type: this.currentRecipient ? 'private' : 'group'
        };
        
        // ★修正：送信中メッセージを適切に表示
        const displayMessage = {
            ...messageData,
            isOwn: true,
            isSending: true
        };
        
        // 送信中メッセージを履歴に追加
        const chatKey = this.getChatKey(displayMessage);
        if (!this.chatHistory.has(chatKey)) {
            this.chatHistory.set(chatKey, []);
        }
        this.chatHistory.get(chatKey).push(displayMessage);
        
        // 現在のチャットに表示
        if (this.isMessageForCurrentChat(displayMessage)) {
            this.displayMessage(displayMessage);
            this.scrollToBottom();
        }
        
        // WebSocket送信
        const sent = wsManager.send(messageData);
        if (!sent) {
            // 送信失敗時は履歴から削除
            const history = this.chatHistory.get(chatKey);
            const index = history.findIndex(msg => msg.message_id === messageId);
            if (index > -1) {
                history.splice(index, 1);
            }
            this.showError('メッセージの送信に失敗しました');
            this.displayChatHistory(); // 表示を更新
            return;
        }
        
        // 入力欄をクリア
        this.elements.chatInput.value = '';
        this.stopTyping();
        this.updateSendButton();
    }
    
    handleMessage(data) {
        if (data.type === 'chat_message') {
            this.addMessage(data);
        } else if (data.type === 'chat_history') {
            this.loadChatHistory(data.messages);
        } else if (data.type === 'user_typing') {
            this.handleUserTyping(data);
        } else if (data.type === 'user_stop_typing') {
            this.handleUserStopTyping(data);
        }
    }
    
    addMessage(messageData) {
        const isOwn = messageData.participant_id === state.participantId;
        const isPrivate = messageData.message_type === 'private';
        
        // ★修正：メッセージを適切な履歴に保存
        const chatKey = this.getChatKey(messageData);
        if (!this.chatHistory.has(chatKey)) {
            this.chatHistory.set(chatKey, []);
        }
        
        // ★追加：重複チェック
        const existingMessage = this.chatHistory.get(chatKey).find(msg => 
            msg.message_id === messageData.message_id
        );
        
        if (!existingMessage) {
            this.chatHistory.get(chatKey).push(messageData);
        }
        
        // 現在表示中のチャットに関連するメッセージのみ表示更新
        const isForCurrentChat = this.isMessageForCurrentChat(messageData);
        
        if (isForCurrentChat) {
            if (isOwn) {
                // 自分のメッセージの送信中状態を更新
                this.updateSendingMessage(messageData);
            } else {
                // 他人のメッセージを表示
                this.displayMessage({
                    ...messageData,
                    isOwn: false,
                    isNew: true
                });
            }
            this.scrollToBottom();
        }
        
        // 未読カウント更新
        if (!isOwn && (!this.isOpen || !isForCurrentChat)) {
            this.incrementUnreadCount(messageData);
        }
        
        // ★追加：参加者リストの未読バッジも更新
        if (!isOwn && isPrivate && !isForCurrentChat) {
            this.updateParticipantsList(state.participantsData || []);
        }
    }
        // 新規追加: メッセージが現在のチャットに関連するかチェック
    isMessageForCurrentChat(messageData) {
        const isPrivate = messageData.message_type === 'private';
        const isOwn = messageData.participant_id === state.participantId;
        
        if (!isPrivate) {
            // グループメッセージは、グループチャット表示中のみ表示
            return this.currentRecipient === null;
        } else {
            // プライベートメッセージの場合
            if (isOwn) {
                // 自分が送信したメッセージ：宛先が現在の相手と一致する場合のみ表示
                return this.currentRecipient === messageData.recipient_id;
            } else {
                // 他人から受信したメッセージ：送信者が現在の相手と一致する場合のみ表示
                return this.currentRecipient === messageData.participant_id;
            }
        }
    }
    
    // 新規追加: チャット履歴のキー生成
    getChatKey(messageData) {
        const isPrivate = messageData.message_type === 'private';
        const isOwn = messageData.participant_id === state.participantId;
        
        if (!isPrivate) {
            return 'group';
        } else {
            // プライベートメッセージの場合、相手のIDをキーに使用
            const otherParticipantId = isOwn ? messageData.recipient_id : messageData.participant_id;
            return `private_${otherParticipantId}`;
        }
    }
    
    // 新規追加: チャット履歴表示
    displayChatHistory() {
        this.elements.chatMessages.innerHTML = '';
        
        const chatKey = this.currentRecipient ? `private_${this.currentRecipient}` : 'group';
        const history = this.chatHistory.get(chatKey) || [];
        
        if (history.length === 0) {
            // ウェルカムメッセージを表示
            const welcomeMessage = this.currentRecipient ? 
                `${this.getCurrentRecipientName()}との個人チャットを開始しました` : 
                'グループチャットです。全員とメッセージを共有できます';
            
            this.elements.chatMessages.innerHTML = `
                <div class="chat-welcome-message text-center text-muted py-4">
                    <div class="welcome-icon mb-2">
                        <i class="fas ${this.currentRecipient ? 'fa-user-friends' : 'fa-users'} fa-2x"></i>
                    </div>
                    <h6>${welcomeMessage}</h6>
                    <small>メッセージを送信して会話を始めましょう</small>
                </div>
            `;
            return;
        }
        
        // メッセージを表示
        history.forEach(messageData => {
            const isOwn = messageData.participant_id === state.participantId;
            this.displayMessage({
                ...messageData,
                isOwn: isOwn
            });
        });
        
        this.scrollToBottom();
    }
    displayMessage(messageData) {
        const messageElement = this.createMessageElement(messageData);
        this.elements.chatMessages.appendChild(messageElement);
        
        if (messageData.isNew) {
            messageElement.classList.add('new-message');
            setTimeout(() => messageElement.classList.remove('new-message'), 2000);
        }
    }
    
    createMessageElement(messageData) {
        const messageDiv = document.createElement('div');
        const isPrivate = messageData.message_type === 'private';
        const isOwn = messageData.isOwn;
        const messageTypeClass = isPrivate ? 'private' : 'group';
        
        messageDiv.className = `chat-message ${isOwn ? 'own' : ''} ${messageData.isSending ? 'sending' : ''} ${messageTypeClass}`;
        messageDiv.dataset.messageId = messageData.message_id;
        
        const isSystemMessage = messageData.message_type === 'system';
        
        if (isSystemMessage) {
            messageDiv.className += ' system';
            messageDiv.innerHTML = `
                <div class="chat-message-bubble system-message">
                    <div class="chat-message-text">${this.escapeHtml(messageData.message)}</div>
                </div>
            `;
        } else {
            const timeStr = messageData.timestamp ? 
                new Date(messageData.timestamp).toLocaleTimeString('ja-JP', { 
                    hour: '2-digit', 
                    minute: '2-digit' 
                }) : '';
            
            // ★修正：宛先情報を適切に表示
            let recipientInfo = '';
            if (isPrivate) {
                if (isOwn && messageData.recipient_name) {
                    // 自分が送信した個人メッセージ
                    recipientInfo = `<div class="message-recipient-info">To: ${this.escapeHtml(messageData.recipient_name)}</div>`;
                } else if (!isOwn) {
                    // 受信した個人メッセージ
                    recipientInfo = `<div class="message-private-indicator"><i class="fas fa-lock me-1"></i>個人メッセージ</div>`;
                }
            }
            
            messageDiv.innerHTML = `
                <div class="chat-message-bubble">
                    ${!isOwn && !isPrivate ? `<div class="chat-message-sender">${this.escapeHtml(messageData.participant_name)}</div>` : ''}
                    ${recipientInfo}
                    <div class="chat-message-text">${this.escapeHtml(messageData.message)}</div>
                    <div class="chat-message-time">${timeStr}</div>
                    ${messageData.isSending ? '<div class="sending-indicator">送信中...</div>' : ''}
                </div>
            `;
        }
        
        return messageDiv;
    }

    
    // 新規追加: 現在の受信者名を取得
    getCurrentRecipientName() {
        if (!this.currentRecipient || !state.participantsData) return '';
        const participant = state.participantsData.find(p => p.participant_id === this.currentRecipient);
        return participant ? participant.participant_name : '';
    }
    updateSendingMessage(messageData) {
        // 履歴内の送信中メッセージを更新
        const chatKey = this.getChatKey(messageData);
        const history = this.chatHistory.get(chatKey);
        
        if (history) {
            const sendingIndex = history.findIndex(msg => 
                msg.message_id === messageData.message_id && msg.isSending
            );
            
            if (sendingIndex > -1) {
                // 送信中メッセージを正式メッセージに更新
                history[sendingIndex] = {
                    ...messageData,
                    isOwn: true,
                    isSending: false
                };
                
                // DOM要素も更新
                const sendingElement = this.elements.chatMessages.querySelector(
                    `.chat-message.sending[data-message-id="${messageData.message_id}"]`
                );
                if (sendingElement) {
                    sendingElement.classList.remove('sending');
                    const sendingIndicator = sendingElement.querySelector('.sending-indicator');
                    if (sendingIndicator) {
                        sendingIndicator.remove();
                    }
                }
            }
        }
    }
    
    loadChatHistory(messages) {
        this.chatHistory.clear();
        
        if (!messages || messages.length === 0) {
            this.displayChatHistory();
            return;
        }
        
        // ★修正：メッセージを適切に分類して保存
        messages.forEach(messageData => {
            const chatKey = this.getChatKey(messageData);
            if (!this.chatHistory.has(chatKey)) {
                this.chatHistory.set(chatKey, []);
            }
            
            // 重複チェック
            const existing = this.chatHistory.get(chatKey).find(msg => 
                msg.message_id === messageData.message_id
            );
            
            if (!existing) {
                this.chatHistory.get(chatKey).push(messageData);
            }
        });
        
        // 各チャット履歴を時系列でソート
        for (const [key, history] of this.chatHistory.entries()) {
            history.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
        }
        
        // 現在のチャット表示を更新
        this.displayChatHistory();
    }
    
    updateParticipantsList(participants) {
        if (!participants || !this.elements.participantsList) return;
        
        const otherParticipants = participants.filter(p => p.participant_id !== state.participantId);
        this.elements.participantsCount.textContent = otherParticipants.length;
        
        if (otherParticipants.length === 0) {
            this.elements.participantsList.innerHTML = `
                <div class="text-center text-muted p-3">
                    <i class="fas fa-user-friends mb-2" style="font-size: 2rem; opacity: 0.5;"></i>
                    <p class="mb-0">他の参加者がいません</p>
                </div>
            `;
            return;
        }
        
        // グループチャット選択項目を追加
        let participantsHTML = `
            <div class="group-chat-item ${this.currentRecipient === null ? 'selected' : ''}" 
                 data-participant-id="" 
                 data-participant-name="全員">
                <div class="chat-participant-status online"></div>
                <div class="flex-grow-1">
                    <div class="fw-bold">
                        <i class="fas fa-users me-2"></i>グループチャット
                    </div>
                    <small>全員とチャット</small>
                </div>
            </div>
        `;
        
        // 個別参加者項目
        participantsHTML += otherParticipants.map(participant => {
            const statusClass = this.getParticipantStatusClass(participant);
            const statusText = this.getParticipantStatusText(participant);
            const isSelected = this.currentRecipient === participant.participant_id;
            const unreadCount = this.privateUnreadCounts.get(participant.participant_id) || 0;
            
            return `
                <div class="chat-participant-item ${statusClass} ${isSelected ? 'selected' : ''}" 
                     data-participant-id="${participant.participant_id}" 
                     data-participant-name="${this.escapeHtml(participant.participant_name)}">
                    <div class="chat-participant-status ${statusClass}"></div>
                    <div class="flex-grow-1">
                        <div class="fw-bold">${this.escapeHtml(participant.participant_name)}</div>
                        <small class="text-muted">${statusText}</small>
                    </div>
                    ${unreadCount > 0 ? `<div class="participant-unread-badge">${unreadCount > 9 ? '9+' : unreadCount}</div>` : ''}
                </div>
            `;
        }).join('');
        
        this.elements.participantsList.innerHTML = participantsHTML;
        
        // クリックイベントを追加
        this.elements.participantsList.querySelectorAll('.chat-participant-item, .group-chat-item').forEach(item => {
            item.addEventListener('click', () => {
                const participantId = item.dataset.participantId || null;
                const participantName = item.dataset.participantName;
                this.selectChatRecipient(participantId, participantName);
            });
        });
    }
        // 新規追加: 参加者選択状態の更新
    updateParticipantSelection() {
        this.elements.participantsList.querySelectorAll('.chat-participant-item, .group-chat-item').forEach(item => {
            const participantId = item.dataset.participantId || null;
            if (participantId === this.currentRecipient) {
                item.classList.add('selected');
            } else {
                item.classList.remove('selected');
            }
        });
    }
    getParticipantStatusClass(participant) {
        if (!participant.is_online) return 'offline';
        if (participant.is_background) return 'background';
        return 'online';
    }
    
    getParticipantStatusText(participant) {
        if (!participant.is_online) return 'オフライン';
        if (participant.is_background) return 'バックグラウンド';
        if (participant.status === 'sharing') return '位置共有中';
        return 'オンライン';
    }
    
    handleTyping() {
        const message = this.elements.chatInput.value.trim();
        this.updateSendButton();
        
        if (message && !this.isTyping) {
            this.isTyping = true;
            this.sendTypingStatus(true);
        } else if (!message && this.isTyping) {
            this.isTyping = false;
            this.sendTypingStatus(false);
        }
        
        // タイピング状態のリセット
        if (this.typingTimeout) {
            clearTimeout(this.typingTimeout);
        }
        
        this.typingTimeout = setTimeout(() => {
            if (this.isTyping) {
                this.isTyping = false;
                this.sendTypingStatus(false);
            }
        }, 3000);
    }
    
    stopTyping() {
        if (this.isTyping) {
            this.isTyping = false;
            this.sendTypingStatus(false);
        }
        
        if (this.typingTimeout) {
            clearTimeout(this.typingTimeout);
            this.typingTimeout = null;
        }
    }
    
    sendTypingStatus(isTyping) {
        if (!state.participantId) return;
        
        const typingData = {
            type: isTyping ? 'user_typing' : 'user_stop_typing',
            participant_id: state.participantId,
            participant_name: state.getParticipantName(),
            recipient_id: this.currentRecipient,
            timestamp: new Date().toISOString()
        };
        
        wsManager.send(typingData);
    }
    
    handleUserTyping(data) {
        if (data.participant_id === state.participantId) return;
        
        // 現在のチャット相手の入力中のみ表示
        if (this.currentRecipient && data.participant_id !== this.currentRecipient) return;
        if (!this.currentRecipient && data.recipient_id) return; // グループチャット中にプライベート入力は表示しない
        
        this.typingUsers.add(data.participant_name);
        this.updateTypingIndicator();
    }
    
    handleUserStopTyping(data) {
        if (data.participant_id === state.participantId) return;
        
        this.typingUsers.delete(data.participant_name);
        this.updateTypingIndicator();
    }
    
    updateTypingIndicator() {
        if (this.typingUsers.size > 0) {
            const names = Array.from(this.typingUsers);
            let text;
            if (names.length === 1) {
                text = `${names[0]}が入力中...`;
            } else if (names.length === 2) {
                text = `${names[0]}と${names[1]}が入力中...`;
            } else {
                text = `${names.length}人が入力中...`;
            }
            
            this.elements.typingIndicator.querySelector('.typing-text').textContent = text;
            this.elements.typingIndicator.style.display = 'flex';
        } else {
            this.elements.typingIndicator.style.display = 'none';
        }
    }
    
    updateSendButton() {
        const hasMessage = this.elements.chatInput.value.trim().length > 0;
        this.elements.chatSendBtn.disabled = !hasMessage;
    }
    
    incrementUnreadCount(messageData) {
        if (messageData.message_type === 'private') {
            this.incrementPrivateUnreadCount(messageData);
        }
        
        this.unreadCount++;
        this.updateUnreadBadge();
    }

        // 新規追加: 個人チャット未読カウント管理
    incrementPrivateUnreadCount(messageData) {
        // 送信者IDを取得（自分が送信者でない場合）
        const participantId = messageData.participant_id === state.participantId 
            ? messageData.recipient_id 
            : messageData.participant_id;
            
        if (participantId) {
            const currentCount = this.privateUnreadCounts.get(participantId) || 0;
            this.privateUnreadCounts.set(participantId, currentCount + 1);
        }
    }
    
    // 新規追加: 個人チャット未読カウントクリア
    clearPrivateUnreadCount(participantId) {
        const clearedCount = this.privateUnreadCounts.get(participantId) || 0;
        this.privateUnreadCounts.set(participantId, 0);
        
        // 全体の未読カウントから減算
        this.unreadCount = Math.max(0, this.unreadCount - clearedCount);
        this.updateUnreadBadge();
        this.updateParticipantsList(state.participantsData || []);
    }
    
    clearUnreadCount() {
        this.unreadCount = 0;
        this.privateUnreadCounts.clear();
        this.updateUnreadBadge();
    }
    
    updateUnreadBadge() {
        if (this.unreadCount > 0) {
            this.elements.unreadCount.textContent = this.unreadCount > 99 ? '99+' : this.unreadCount;
            this.elements.notificationBadge.style.display = 'block';
            this.elements.notificationBadge.className = 'position-absolute top-0 start-100 translate-middle badge rounded-pill bg-danger total-unread-badge';
        } else {
            this.elements.notificationBadge.style.display = 'none';
        }
    }
    
    
    requestChatHistory() {
        if (!state.participantId) return;
        
        const historyRequest = {
            type: 'chat_history_request',
            participant_id: state.participantId,
            session_id: state.sessionId,
            timestamp: new Date().toISOString()
        };
        
        wsManager.send(historyRequest);
    }
    
    scrollToBottom() {
        if (this.elements.messagesContainer) {
            this.elements.messagesContainer.scrollTop = this.elements.messagesContainer.scrollHeight;
        }
    }
    
    generateMessageId() {
        return `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    }
    
    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }
    
    showError(message) {
        console.error('Chat error:', message);
        // 必要に応じてエラー表示のUIを追加
    }
    
    // システムメッセージを追加
    addSystemMessage(message) {
        const systemMessage = {
            message_id: this.generateMessageId(),
            message_type: 'system',
            message: message,
            timestamp: new Date().toISOString(),
            participant_id: 'system',
            participant_name: 'システム'
        };
        
        this.displayMessage({
            ...systemMessage,
            isOwn: false
        });
        
        this.scrollToBottom();
    }
    
    // 接続状態の変更時にシステムメッセージを追加
    handleConnectionStatusChange(isConnected) {
        if (this.isOpen) {
            if (isConnected) {
                this.addSystemMessage('チャットに接続しました');
            } else {
                this.addSystemMessage('チャット接続が切断されました');
            }
        }
    }
}

// === チャット初期化 ===
let chatManager;

// DOMContentLoaded イベントで初期化
document.addEventListener('DOMContentLoaded', function() {
    chatManager = new ChatManager();
    
    // グローバルアクセス用
    window.chatManager = chatManager;
    
    console.log('チャット機能初期化完了');
});



// === アプリケーション開始 ===
document.addEventListener('DOMContentLoaded', function() {
    // データ整合性チェック
    if (!validateData()) {
        return;
    }
    
    // アプリケーションを初期化して開始
    const app = new LocationSharingApp();
    app.init().catch(error => {
        console.error('アプリケーション初期化エラー:', error);
        ui.showNotification('アプリケーションの初期化に失敗しました', 'error');
    });
});

// === デバッグ用関数 ===
function getConnectionDebugInfo() {
    return {
        isInBackground: state?.isInBackground || false,
        isMobile: wsManager?.isMobileDevice() || false,
        websocketState: wsManager?.websocket ? wsManager.websocket.readyState : 'null',
        reconnectAttempts: state?.reconnectAttempts || 0,
        backgroundReconnectAttempts: state?.backgroundReconnectAttempts || 0,
        lastSuccessfulConnection: state?.lastSuccessfulConnection ? 
            new Date(state.lastSuccessfulConnection).toISOString() : 'null',
        participantsCount: state?.participantsData?.length || 0,
        isSharing: state?.isSharing || false
    };
}

// デバッグ用関数をグローバルに公開
window.getConnectionDebugInfo = getConnectionDebugInfo;
