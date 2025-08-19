# tracker/models.py
from django.db import models
import uuid
from django.utils import timezone
from datetime import timedelta

class LocationSession(models.Model):
    """位置情報共有セッション"""
    DURATION_CHOICES = [
        (15, '15分'),
        (30, '30分'),
        (60, '1時間'),
        (120, '2時間'),
        (240, '4時間'),
        (480, '8時間'),
        (720, '12時間'),
    ]
    
    session_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    duration_minutes = models.IntegerField(choices=DURATION_CHOICES, default=30)
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField()
    is_active = models.BooleanField(default=True)
    chat_enabled = models.BooleanField(default=True, help_text="チャット機能の有効/無効")
    max_chat_messages = models.IntegerField(default=1000, help_text="保存するチャットメッセージの上限")
    # WebSocket関連のメタデータ
    max_participants = models.IntegerField(default=50)  # 最大参加者数
    
    def save(self, *args, **kwargs):
        if not self.expires_at:
            self.expires_at = timezone.now() + timedelta(minutes=self.duration_minutes)
        super().save(*args, **kwargs)
    
    def is_expired(self):
        return timezone.now() > self.expires_at
    
    def get_share_url(self):
        return f"/share/{self.session_id}"
    
    def get_websocket_url(self, request=None):
        """WebSocket接続URLを取得"""
        protocol = 'wss' if request and request.is_secure() else 'ws'
        host = request.get_host() if request else 'localhost:8000'
        return f"{protocol}://{host}/ws/location/{self.session_id}/"
    
    def get_active_participants_count(self):
        """アクティブな参加者数を取得"""
        return self.locations.filter(is_active=True).count()
    
    def get_active_participants(self):
        """アクティブな参加者のリストを取得"""
        return self.locations.filter(is_active=True).order_by('-last_updated')
    
    # def cleanup_inactive_participants(self, inactive_threshold_minutes=5):
    #     """非アクティブな参加者をクリーンアップ"""
    #     threshold_time = timezone.now() - timedelta(minutes=inactive_threshold_minutes)
    #     inactive_count = self.locations.filter(
    #         last_updated__lt=threshold_time,
    #         is_active=True
    #     ).update(is_active=False)
    #     return inactive_count
    
    def __str__(self):
        return f"Session {self.session_id} - {self.duration_minutes}分"

class LocationData(models.Model):
    """位置情報データ"""
    session = models.ForeignKey(LocationSession, on_delete=models.CASCADE, related_name='locations')
    participant_id = models.CharField(max_length=50)
    participant_name = models.CharField(max_length=100, blank=True)
    latitude = models.DecimalField(decimal_places=10, max_digits=13, null=True, blank=True)
    longitude = models.DecimalField(decimal_places=10, max_digits=13, null=True, blank=True)
    accuracy = models.FloatField(blank=True, null=True)
    timestamp = models.DateTimeField(auto_now_add=True)
    last_updated = models.DateTimeField(auto_now=True)
    is_mobile = models.BooleanField(default=False)
    is_active = models.BooleanField(default=True)
    is_background = models.BooleanField(default=False)
    is_online = models.BooleanField(default=True)
    connection_count = models.IntegerField(default=0)
    ip_address = models.GenericIPAddressField(null=True, blank=True)
    first_seen = models.DateTimeField(auto_now_add=True, null=True, blank=True)
    altitude = models.FloatField(blank=True, null=True)
    heading = models.FloatField(blank=True, null=True)
    speed = models.FloatField(blank=True, null=True)
    # 滞在時間関連フィールドを追加
    stay_start_time = models.DateTimeField(null=True, blank=True)
    total_stay_minutes = models.IntegerField(default=0)
    last_position_lat = models.FloatField(null=True, blank=True)
    last_position_lng = models.FloatField(null=True, blank=True)
    # チャット関連フィールド
    last_chat_activity = models.DateTimeField(null=True, blank=True, help_text="最後のチャット活動時刻")
    chat_messages_count = models.IntegerField(default=0, help_text="送信したチャットメッセージ数")
    private_messages_count = models.IntegerField(default=0, help_text="送信した個人メッセージ数")  # 新規追加
    is_typing = models.BooleanField(default=False, help_text="現在入力中かどうか")
    typing_started_at = models.DateTimeField(null=True, blank=True, help_text="入力開始時刻")
    typing_recipient_id = models.CharField(max_length=50, null=True, blank=True, help_text="入力中の宛先ID")  # 新規追加

    status = models.CharField(
        max_length=20, 
        choices=[
            ('waiting', '共有待機中'),
            ('sharing', '共有中'),
            ('stopped', '共有停止中'),
        ],
        default='waiting'
    )
    # === 新規追加：オフライン参加者対応フィールド ===
    has_shared_before = models.BooleanField(default=False, help_text="一度でも位置情報を共有した履歴")
    last_seen_at = models.DateTimeField(null=True, blank=True, help_text="最後に確認した時刻")
    # === 滞在時間関連フィールド（新規追加） ===
    stay_start_time = models.DateTimeField(null=True, blank=True, help_text="現在位置での滞在開始時刻")
    last_move_time = models.DateTimeField(null=True, blank=True, help_text="最後に移動した時刻")
    total_stay_minutes = models.IntegerField(default=0, help_text="累計滞在時間（分）")

    # === 永続的な参加者識別フィールド（新規追加） ===
    persistent_participant_id = models.CharField(
        max_length=100, 
        blank=True, 
        null=True, 
        db_index=True,
        help_text="IPアドレスが変わっても同一参加者を識別するための永続ID"
    )
    
    session_fingerprint = models.CharField(
        max_length=100, 
        blank=True, 
        null=True, 
        db_index=True,
        help_text="ブラウザ固有の識別子（Canvas fingerprint等）"
    )

    def calculate_current_stay_minutes(self):
        """現在の滞在時間を計算（分単位）"""
        if not self.stay_start_time:
            return 0
        
        now = timezone.now()
        stay_duration = (now - self.stay_start_time).total_seconds() / 60
        return int(stay_duration)
    
    def get_total_stay_minutes(self):
        """総滞在時間を取得（現在の滞在時間も含む）"""
        current_stay = self.calculate_current_stay_minutes()
        return self.total_stay_minutes + current_stay
    
    class Meta:
        unique_together = ['session', 'participant_id']
        ordering = ['-last_updated']
        indexes = [
            models.Index(fields=['session', 'is_active']),
            models.Index(fields=['participant_id', 'last_updated']),
            models.Index(fields=['session', 'is_active', 'last_updated']),
            # 新規追加インデックス
            models.Index(fields=['session', 'persistent_participant_id', 'is_active'], name='loc_persistent_idx'),
            models.Index(fields=['session', 'session_fingerprint', 'is_active'], name='loc_fingerprint_idx'),
        ]
    
    def get_display_name(self):
        """表示用の名前を取得"""
        return self.participant_name or f'参加者{self.participant_id[:8]}'
    
    def is_recently_active(self, minutes=1):
        """最近アクティブだったかチェック"""
        threshold = timezone.now() - timedelta(minutes=minutes)
        return self.last_updated > threshold
    
    def update_location(self, latitude, longitude, accuracy=None, **kwargs):
        """位置情報を更新"""
        self.latitude = latitude
        self.longitude = longitude
        if accuracy is not None:
            self.accuracy = accuracy
        
        # 追加のフィールドを更新
        for field, value in kwargs.items():
            if hasattr(self, field) and value is not None:
                setattr(self, field, value)
        
        self.last_updated = timezone.now()
        self.is_active = True
        self.save()
    
    # def set_offline(self):
    #     """オフライン状態に設定"""
    #     self.is_active = False
    #     self.is_online = False
    #     self.connection_count = 0
    #     self.save()
    
    def increment_connection(self):
        """WebSocket接続数を増加"""
        self.connection_count += 1
        self.is_online = True
        self.is_active = True
        self.save()
    
    def decrement_connection(self):
        """WebSocket接続数を減少"""
        self.connection_count = max(0, self.connection_count - 1)
        if self.connection_count == 0:
            self.is_online = False
        self.save()
    
    def __str__(self):
        name = self.get_display_name()
        return f"{name} - {self.latitude}, {self.longitude}"

class SessionLog(models.Model):
    """セッション利用ログ（統計・デバッグ用）"""
    ACTION_CHOICES = [
        ('created', 'セッション作成'),
        ('joined', '参加'),
        ('left', '退出'),
        ('expired', '期限切れ'),
        ('location_updated', '位置更新'),
        ('websocket_connected', 'WebSocket接続'),
        ('websocket_disconnected', 'WebSocket切断'),
        ('error', 'エラー'),
    ]
    
    session = models.ForeignKey(LocationSession, on_delete=models.CASCADE, related_name='logs')
    action = models.CharField(max_length=50, choices=ACTION_CHOICES)
    participant_id = models.CharField(max_length=50, blank=True)
    ip_address = models.GenericIPAddressField(blank=True, null=True)
    user_agent = models.TextField(blank=True)
    timestamp = models.DateTimeField(auto_now_add=True)
    
    # WebSocket関連の追加情報
    connection_id = models.CharField(max_length=100, blank=True)  # WebSocket接続ID
    error_message = models.TextField(blank=True)  # エラーメッセージ
    additional_data = models.JSONField(blank=True, null=True)  # 追加のメタデータ
    
    class Meta:
        ordering = ['-timestamp']
        indexes = [
            models.Index(fields=['session', 'action']),
            models.Index(fields=['participant_id', 'timestamp']),
            models.Index(fields=['action', 'timestamp']),
        ]
    
    def __str__(self):
        action_display = dict(self.ACTION_CHOICES).get(self.action, self.action)
        return f"{action_display} - {self.session.session_id}"

class WebSocketConnection(models.Model):
    """WebSocket接続の管理"""
    session = models.ForeignKey(LocationSession, on_delete=models.CASCADE, related_name='connections')
    participant_id = models.CharField(max_length=50)
    channel_name = models.CharField(max_length=255)  # Django Channelsのチャンネル名
    connected_at = models.DateTimeField(auto_now_add=True)
    last_ping = models.DateTimeField(auto_now=True)
    is_active = models.BooleanField(default=True)
    
    class Meta:
        unique_together = ['session', 'participant_id', 'channel_name']
        indexes = [
            models.Index(fields=['session', 'is_active']),
            models.Index(fields=['participant_id', 'is_active']),
        ]
    
    def is_connected(self, timeout_minutes=2):
        """接続が生きているかチェック"""
        if not self.is_active:
            return False
        threshold = timezone.now() - timedelta(minutes=timeout_minutes)
        return self.last_ping > threshold
    
    def ping(self):
        """接続のpingを更新"""
        self.last_ping = timezone.now()
        self.save()
    
    def disconnect(self):
        """接続を切断状態に設定"""
        self.is_active = False
        self.save()
    
    def __str__(self):
        return f"{self.participant_id} - {self.channel_name}"
    
# 新規追加：チャットメッセージモデル
class ChatMessage(models.Model):
    """チャットメッセージ（個人チャット対応）"""
    MESSAGE_TYPES = [
        ('group', 'グループメッセージ'),
        ('private', '個人メッセージ'),
        ('system', 'システムメッセージ'),
        ('notification', '通知メッセージ'),
    ]
    
    session = models.ForeignKey(LocationSession, on_delete=models.CASCADE, related_name='chat_messages')
    participant_id = models.CharField(max_length=50)
    participant_name = models.CharField(max_length=100)
    message_type = models.CharField(max_length=20, choices=MESSAGE_TYPES, default='group')
    message = models.TextField(max_length=500)
    timestamp = models.DateTimeField(auto_now_add=True)
    is_active = models.BooleanField(default=True)
    
    # 個人チャット用フィールド（新規追加）
    recipient_id = models.CharField(max_length=50, null=True, blank=True, help_text="個人チャットの宛先ID")
    recipient_name = models.CharField(max_length=100, blank=True, help_text="個人チャットの宛先名")
    
    # メッセージメタデータ
    ip_address = models.GenericIPAddressField(null=True, blank=True)
    is_mobile = models.BooleanField(default=False)
    edited_at = models.DateTimeField(null=True, blank=True)
    reply_to = models.ForeignKey('self', on_delete=models.CASCADE, null=True, blank=True, related_name='replies')
    
    # 既読管理（新規追加）
    read_by = models.JSONField(default=list, help_text="メッセージを既読した参加者IDのリスト")
    read_at = models.DateTimeField(null=True, blank=True, help_text="最初に既読された時刻")
    
    class Meta:
        ordering = ['timestamp']
        indexes = [
            models.Index(fields=['session', 'timestamp']),
            models.Index(fields=['session', 'is_active', 'timestamp']),
            models.Index(fields=['participant_id', 'timestamp']),
            # 個人チャット用インデックス（新規追加）
            models.Index(fields=['session', 'message_type', 'participant_id', 'recipient_id']),
            models.Index(fields=['session', 'recipient_id', 'timestamp']),
        ]
    
    def __str__(self):
        type_str = "→" + self.recipient_name if self.message_type == 'private' else "[全員]"
        return f"{self.participant_name}{type_str}: {self.message[:30]}..."
    
    def get_formatted_time(self):
        """フォーマットされた時刻を取得"""
        return self.timestamp.strftime('%H:%M')
    
    def is_recent(self, minutes=5):
        """最近のメッセージかチェック"""
        threshold = timezone.now() - timedelta(minutes=minutes)
        return self.timestamp > threshold
    
    def mark_as_read(self, participant_id: str):
        """メッセージを既読にマーク"""
        if participant_id not in self.read_by:
            self.read_by.append(participant_id)
            if not self.read_at:
                self.read_at = timezone.now()
            self.save()
    
    def is_read_by(self, participant_id: str) -> bool:
        """指定参加者が既読したかチェック"""
        return participant_id in self.read_by
    
    def get_chat_participants(self):
        """このメッセージに関連する参加者IDのリストを取得"""
        if self.message_type == 'private':
            return [self.participant_id, self.recipient_id] if self.recipient_id else [self.participant_id]
        else:
            return []  # グループメッセージは全員対象