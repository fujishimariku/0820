# tracker/consumers.py - リファクタリング版（完全版）
import json
import logging
import re
import threading
import time
import uuid
from datetime import datetime, timedelta
from typing import Dict, Any, Optional, List

from channels.generic.websocket import AsyncWebsocketConsumer
from channels.db import database_sync_to_async
from django.utils import timezone
from django.core.exceptions import ValidationError
from django.utils.html import escape
from django.core.cache import cache
from django.db.models import Q
from .models import LocationSession, LocationData

logger = logging.getLogger(__name__)

# 定数
class Config:
    MAX_PARTICIPANT_NAME_LENGTH = 30
    MAX_MESSAGE_LENGTH = 200
    MAX_WEBSOCKET_MESSAGE_SIZE = 4096
    MAX_MESSAGES_PER_MINUTE = 100
    MAX_CONNECTIONS_PER_SESSION = 20
    DESKTOP_OFFLINE_DELAY = 120  # 2分
    MOBILE_OFFLINE_DELAY = 300   # 5分
    # チャット関連定数
    MAX_CHAT_MESSAGE_LENGTH = 500
    MAX_CHAT_MESSAGES_PER_MINUTE = 30
    MAX_CHAT_HISTORY_MESSAGES = 100
    TYPING_TIMEOUT_SECONDS = 3
    ALLOWED_MESSAGE_TYPES = [
        'join', 'location_update', 'name_update', 'background_status_update',
        'immediate_foreground_return', 'stop_sharing', 'sync_status', 
        'offline', 'leave', 'ping', 'notification',
        # チャット関連
        'chat_message', 'chat_history_request', 'user_typing', 'user_stop_typing'
    ]
    ALLOWED_STATUSES = ['waiting', 'sharing', 'stopped']
    ALLOWED_NOTIFICATION_TYPES = ['info', 'success', 'warning', 'danger', 'secondary']


class LocationConsumer(AsyncWebsocketConsumer):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.session_id: Optional[str] = None
        self.room_group_name: Optional[str] = None
        self.participant_id: Optional[str] = None
        self.client_ip: Optional[str] = None
        self.is_mobile: bool = False
        self.message_count: int = 0
        self.last_message_time = timezone.now()
        # チャット関連の初期化を追加
        self.chat_message_count = 0
        self.last_chat_message_time = timezone.now()
        self.is_user_typing = False
        self.typing_timeout_task = None

    async def connect(self):
        """WebSocket接続処理"""
        try:
            self.session_id = self.scope['url_route']['kwargs']['session_id']
            self.room_group_name = f'location_{self.session_id}'
            self.client_ip = self._get_client_ip()

            # 事前検証
            if not self._validate_session_id(self.session_id):
                logger.warning(f"Invalid session_id: {self.session_id} from {self.client_ip}")
                await self.close(code=4000)
                return

            if not await self._check_session_exists():
                logger.warning(f"Session not found: {self.session_id}")
                await self.close(code=4404)
                return

            if not await self._check_connection_limit():
                logger.warning(f"Connection limit exceeded: {self.session_id}")
                await self.close(code=4429)
                return

            # 既存参加者チェック
            existing_participant = await self._get_participant_by_ip()
            if existing_participant:
                self.participant_id = existing_participant['participant_id']

            # グループ参加
            await self.channel_layer.group_add(self.room_group_name, self.channel_name)
            await self.accept()
            
            logger.info(f"WebSocket connected: {self.session_id} from {self.client_ip}")

        except Exception as e:
            logger.error(f"Connection error: {str(e)}")
            await self.close(code=4500)

    async def disconnect(self, close_code):
        """WebSocket切断処理（退出時の重複参加防止版）"""
        if self.participant_id:
            try:
                # 入力状態をクリア
                if self.participant_id:
                    await self._clear_user_typing(self.participant_id)
                # ★ 修正：退出処理の場合は参加者を完全削除（再追加しない）
                if close_code == 1000 and hasattr(self, '_is_leaving') and self._is_leaving:
                    logger.info(f"User leaving disconnect: {self.participant_id}")
                    # 退出の場合は完全削除
                    await self._deactivate_participant(self.participant_id)
                    await self._broadcast_locations()
                    # グループ退出
                    if self.room_group_name:
                        await self.channel_layer.group_discard(self.room_group_name, self.channel_name)
                    return
                
                # 現在の参加者情報を取得して名前を保持
                current_participant = await self._get_current_participant_info()
                participant_name = current_participant.get('participant_name', '') if current_participant else ''
                
                # 切断タイプに応じた処理
                if close_code == 1000:  # 正常終了（ページ閉じ）
                    logger.info(f"Normal disconnect (page close): {self.participant_id}")
                    # ページ閉じの場合は名前を保持してバックグラウンド状態に設定
                    await self._update_participant_status(
                        self.participant_id, participant_name,  # 名前を明示的に保持
                        is_online=True,  # オンライン状態維持
                        is_background=True,  # バックグラウンド状態
                        page_unloading=True,
                        immediate_update=True,
                        preserve_name=True  # 名前保持フラグ追加
                    )
                    await self._broadcast_locations()
                    
                    # その後遅延オフライン処理を開始
                    await self._handle_page_close_disconnect()
                else:  # 異常終了
                    logger.info(f"Abnormal disconnect: {self.participant_id} (code: {close_code})")
                    # 異常終了でも名前は保持してバックグラウンド状態に移行
                    await self._update_participant_status(
                        self.participant_id, participant_name,  # 名前を明示的に保持
                        is_online=True,
                        is_background=True,
                        immediate_update=True,
                        preserve_name=True  # 名前保持フラグ追加
                    )
                    await self._broadcast_locations()
                    
                    delay = Config.MOBILE_OFFLINE_DELAY if self.is_mobile else Config.DESKTOP_OFFLINE_DELAY
                    await self._schedule_delayed_offline(delay)

            except Exception as e:
                logger.error(f"Disconnect error for {self.participant_id}: {str(e)}")

        # グループ退出
        if self.room_group_name:
            await self.channel_layer.group_discard(self.room_group_name, self.channel_name)

    # === 新規追加：現在の参加者情報取得メソッド ===
    @database_sync_to_async
    def _get_current_participant_info(self) -> Optional[Dict[str, Any]]:
        """現在の参加者情報を取得（名前保持用）"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)
            participant = LocationData.objects.filter(
                session=session,
                participant_id=self.participant_id,
                is_active=True
            ).first()
            
            if participant:
                return {
                    'participant_id': participant.participant_id,
                    'participant_name': participant.participant_name,
                    'status': participant.status,
                    'is_background': participant.is_background,
                    'is_online': participant.is_online
                }
            return None
        except Exception as e:
            logger.error(f"Get current participant info error: {str(e)}")
            return None
        

    async def receive(self, text_data):
        """メッセージ受信処理"""
        # サイズ・レートチェック
        if len(text_data) > Config.MAX_WEBSOCKET_MESSAGE_SIZE:
            await self.close(code=4413)
            return

        if not await self._check_rate_limit():
            await self.close(code=4429)
            return

        try:
            data = json.loads(text_data)
            message_type = data.get('type')

            if message_type not in Config.ALLOWED_MESSAGE_TYPES:
                await self._send_error("無効なメッセージタイプです")
                return

            # ハンドラー実行
            await self._dispatch_message(message_type, data)

        except json.JSONDecodeError:
            await self._send_error("無効なJSONフォーマットです")
        except Exception as e:
            logger.error(f"Message processing error: {str(e)}")
            await self._send_error("メッセージ処理中にエラーが発生しました")

    # === メッセージハンドラー ===

    async def _dispatch_message(self, message_type: str, data: Dict[str, Any]):
        """メッセージタイプに応じたハンドラーを実行"""
        handlers = {
            'join': self._handle_join,
            'location_update': self._handle_location_update,
            'name_update': self._handle_name_update,
            'background_status_update': self._handle_background_status_update,
            'immediate_foreground_return': self._handle_immediate_foreground_return,  # 新規追加
            'stop_sharing': self._handle_stop_sharing,
            'sync_status': self._handle_sync_status,
            'offline': self._handle_offline,
            'leave': self._handle_leave,
            'ping': self._handle_ping,
            'notification': self._handle_notification,
            'chat_message': self._handle_chat_message,
            'chat_history_request': self._handle_chat_history_request,
            'user_typing': self._handle_user_typing,
            'user_stop_typing': self._handle_user_stop_typing,
        }

        handler = handlers.get(message_type)
        if handler:
            await handler(data)

 # === チャット関連ハンドラー（新規追加） ===

    async def _handle_chat_message(self, data: Dict[str, Any]):
        """チャットメッセージ処理（修正版）"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))
            message = self._sanitize_chat_message(data.get('message', ''))
            message_id = data.get('message_id', '')
            recipient_id = data.get('recipient_id')
            message_type = data.get('message_type', 'group')

            if not message:
                await self._send_error('メッセージが空です')
                return

            # チャット専用レート制限チェック
            if not await self._check_chat_rate_limit():
                await self._send_error('メッセージの送信頻度が高すぎます')
                return

            # 個人チャットの場合は宛先の存在確認
            recipient_name = None
            if recipient_id and message_type == 'private':
                recipient_name = await self._validate_recipient(recipient_id)
                if not recipient_name:
                    await self._send_error('指定された宛先が見つかりません')
                    return

            # メッセージをデータベースに保存
            chat_message = await self._save_chat_message({
                'participant_id': participant_id,
                'participant_name': participant_name,
                'message': message,
                'message_type': message_type,
                'message_id': message_id,
                'recipient_id': recipient_id,
                'recipient_name': recipient_name
            })

            if chat_message:
                # 入力状態をクリア
                await self._clear_user_typing(participant_id)
                
                # ★修正：メッセージタイプに応じて適切にブロードキャスト
                if message_type == 'private' and recipient_id:
                    # 個人チャット: 送信者と受信者のみに送信
                    await self._broadcast_private_message(chat_message, participant_id, recipient_id)
                else:
                    # グループチャット: 全参加者にブロードキャスト
                    await self._broadcast_group_message(chat_message)

        except ValidationError as e:
            await self._send_error(str(e))
        except Exception as e:
            logger.error(f"Chat message error: {str(e)}")
            await self._send_error('メッセージの送信に失敗しました')

    async def _broadcast_group_message(self, chat_message: Dict[str, Any]):
            """グループメッセージをブロードキャスト（新規追加）"""
            await self.channel_layer.group_send(
                self.room_group_name,
                {
                    'type': 'chat_message_broadcast',
                    'message_id': chat_message['message_id'],
                    'participant_id': chat_message['participant_id'],
                    'participant_name': chat_message['participant_name'],
                    'message': chat_message['message'],
                    'timestamp': chat_message['timestamp'],
                    'message_type': 'group'
                }
            )

    async def _broadcast_private_message(self, chat_message: Dict[str, Any], sender_id: str, recipient_id: str):
        """個人メッセージをブロードキャスト（修正版）"""
        try:
            # セッション内の全接続を取得して、対象参加者のチャンネルを特定
            await self.channel_layer.group_send(
                self.room_group_name,
                {
                    'type': 'private_message_filter',
                    'message_id': chat_message['message_id'],
                    'participant_id': sender_id,
                    'participant_name': chat_message['participant_name'],
                    'message': chat_message['message'],
                    'timestamp': chat_message['timestamp'],
                    'message_type': 'private',
                    'recipient_id': recipient_id,
                    'recipient_name': chat_message.get('recipient_name', ''),
                    'target_participants': [sender_id, recipient_id]  # 対象参加者を明示
                }
            )
        except Exception as e:
            logger.error(f"Private message broadcast error: {str(e)}")

    # ★新規追加：個人メッセージフィルタリングハンドラー
    async def private_message_filter(self, event):
        """個人メッセージのフィルタリングとブロードキャスト"""
        target_participants = event.get('target_participants', [])
        
        # 自分が対象参加者の場合のみ送信
        if self.participant_id in target_participants:
            await self.send_json({
                'type': 'chat_message',
                'message_id': event['message_id'],
                'participant_id': event['participant_id'],
                'participant_name': event['participant_name'],
                'message': event['message'],
                'timestamp': event['timestamp'],
                'message_type': 'private',
                'recipient_id': event['recipient_id'],
                'recipient_name': event['recipient_name']
            })

    @database_sync_to_async
    def _validate_recipient(self, recipient_id: str) -> Optional[str]:
        """宛先の存在確認と名前取得"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)
            recipient = LocationData.objects.filter(
                session=session,
                participant_id=recipient_id,
                is_active=True
            ).first()
            
            return recipient.participant_name if recipient else None
            
        except Exception as e:
            logger.error(f"Recipient validation error: {str(e)}")
            return None

    @database_sync_to_async
    def _get_participant_channels(self, participant_ids: List[str]) -> List[str]:
        """指定された参加者のアクティブなチャンネル名を取得"""
        try:
            from .models import WebSocketConnection
            
            session = LocationSession.objects.get(session_id=self.session_id)
            connections = WebSocketConnection.objects.filter(
                session=session,
                participant_id__in=participant_ids,
                is_active=True
            )
            
            return [conn.channel_name for conn in connections]
            
        except Exception as e:
            logger.error(f"Get participant channels error: {str(e)}")
            return []

    async def _handle_chat_history_request(self, data: Dict[str, Any]):
        """チャット履歴要求処理"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            limit = min(int(data.get('limit', 50)), Config.MAX_CHAT_HISTORY_MESSAGES)

            # チャット履歴を取得
            messages = await self._get_chat_history(limit)

            await self.send_json({
                'type': 'chat_history',
                'messages': messages,
                'participant_id': participant_id
            })

        except ValidationError as e:
            await self._send_error(str(e))
        except Exception as e:
            logger.error(f"Chat history request error: {str(e)}")
            await self._send_error('チャット履歴の取得に失敗しました')

    async def _handle_user_typing(self, data: Dict[str, Any]):
        """ユーザー入力中処理（個人チャット対応）"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))
            recipient_id = data.get('recipient_id')  # 新規追加

            # 入力状態を更新
            await self._update_user_typing_status(participant_id, True)
            self.is_user_typing = True

            if recipient_id:
                # 個人チャット: 特定の相手にのみ通知
                target_channels = await self._get_participant_channels([recipient_id])
                for channel_name in target_channels:
                    await self.channel_layer.send(channel_name, {
                        'type': 'user_typing_private',
                        'participant_id': participant_id,
                        'participant_name': participant_name,
                        'recipient_id': recipient_id,
                        'timestamp': timezone.now().isoformat()
                    })
            else:
                # グループチャット: 全員に通知
                await self.channel_layer.group_send(
                    self.room_group_name,
                    {
                        'type': 'user_typing_broadcast',
                        'participant_id': participant_id,
                        'participant_name': participant_name,
                        'timestamp': timezone.now().isoformat()
                    }
                )

            # タイムアウト処理
            await self._schedule_typing_timeout(participant_id)

        except ValidationError as e:
            await self._send_error(str(e))
        except Exception as e:
            logger.error(f"User typing error: {str(e)}")

    # 新規追加: 個人入力中ブロードキャスト
    async def user_typing_private(self, event):
        """個人チャット入力中ブロードキャスト"""
        await self.send_json({
            'type': 'user_typing',
            'participant_id': event['participant_id'],
            'participant_name': event['participant_name'],
            'recipient_id': event['recipient_id'],
            'timestamp': event['timestamp']
        })

    async def _handle_user_stop_typing(self, data: Dict[str, Any]):
        """ユーザー入力停止処理"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))

            await self._clear_user_typing(participant_id)

            # 他の参加者に通知
            await self.channel_layer.group_send(
                self.room_group_name,
                {
                    'type': 'user_stop_typing_broadcast',
                    'participant_id': participant_id,
                    'participant_name': participant_name,
                    'timestamp': timezone.now().isoformat()
                }
            )

        except ValidationError as e:
            await self._send_error(str(e))
        except Exception as e:
            logger.error(f"User stop typing error: {str(e)}")

    # === チャット関連ユーティリティメソッド（新規追加） ===

    def _sanitize_chat_message(self, message: str) -> str:
        """チャットメッセージサニタイズ"""
        if not message:
            return ''
        message = escape(message.strip())
        return message[:Config.MAX_CHAT_MESSAGE_LENGTH]

    async def _check_chat_rate_limit(self) -> bool:
        """チャット専用レート制限チェック"""
        now = timezone.now()
        if (now - self.last_chat_message_time).total_seconds() >= 60:
            self.chat_message_count = 0
            self.last_chat_message_time = now

        self.chat_message_count += 1
        return self.chat_message_count <= Config.MAX_CHAT_MESSAGES_PER_MINUTE

    async def _schedule_typing_timeout(self, participant_id: str):
        """入力タイムアウトスケジュール"""
        import asyncio
        
        # 既存のタイムアウトタスクをキャンセル
        if self.typing_timeout_task:
            self.typing_timeout_task.cancel()

        async def timeout_task():
            try:
                await asyncio.sleep(Config.TYPING_TIMEOUT_SECONDS)
                if self.is_user_typing:
                    await self._clear_user_typing(participant_id)
                    await self.channel_layer.group_send(
                        self.room_group_name,
                        {
                            'type': 'user_stop_typing_broadcast',
                            'participant_id': participant_id,
                            'participant_name': '',
                            'timestamp': timezone.now().isoformat(),
                            'timeout': True
                        }
                    )
            except asyncio.CancelledError:
                pass
            except Exception as e:
                logger.error(f"Typing timeout error: {str(e)}")

        self.typing_timeout_task = asyncio.create_task(timeout_task())

    async def _clear_user_typing(self, participant_id: str):
        """ユーザー入力状態クリア"""
        self.is_user_typing = False
        if self.typing_timeout_task:
            self.typing_timeout_task.cancel()
            self.typing_timeout_task = None
        
        await self._update_user_typing_status(participant_id, False)

    # === チャット関連データベース操作メソッド（新規追加） ===

    @database_sync_to_async
    def _save_chat_message(self, data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """チャットメッセージ保存（修正版）"""
        try:
            from .models import ChatMessage
            
            session = LocationSession.objects.get(session_id=self.session_id)

            # ★修正：メッセージ数制限チェックとクリーンアップ
            message_count = ChatMessage.objects.filter(session=session, is_active=True).count()
            if message_count >= session.max_chat_messages:
                # 古いメッセージを削除（論理削除ではなく物理削除）
                old_messages = ChatMessage.objects.filter(
                    session=session, is_active=True
                ).order_by('timestamp')[:message_count - session.max_chat_messages + 1]
                
                for old_msg in old_messages:
                    old_msg.delete()

            # 新しいメッセージを保存
            chat_message = ChatMessage.objects.create(
                session=session,
                participant_id=data['participant_id'],
                participant_name=data['participant_name'],
                message=data['message'],
                message_type=data.get('message_type', 'group'),
                recipient_id=data.get('recipient_id'),
                recipient_name=data.get('recipient_name', ''),
                ip_address=self.client_ip,
                is_mobile=self.is_mobile
            )

            # ★修正：参加者のチャット統計を更新
            from django.db import models
            update_data = {
                'last_chat_activity': timezone.now(),
                'chat_messages_count': models.F('chat_messages_count') + 1
            }
            
            # 個人メッセージの場合は個人メッセージカウントも更新
            if data.get('message_type') == 'private':
                update_data['private_messages_count'] = models.F('private_messages_count') + 1

            LocationData.objects.filter(
                session=session,
                participant_id=data['participant_id']
            ).update(**update_data)

            return {
                'message_id': data.get('message_id', str(chat_message.id)),
                'timestamp': chat_message.timestamp.isoformat(),
                'id': chat_message.id,
                'participant_id': data['participant_id'],
                'participant_name': data['participant_name'],
                'message': data['message'],
                'message_type': data.get('message_type', 'group'),
                'recipient_id': data.get('recipient_id'),
                'recipient_name': data.get('recipient_name', '')
            }

        except Exception as e:
            logger.error(f"Chat message save error: {str(e)}")
            return None


    @database_sync_to_async
    def _get_chat_history(self, limit: int = 50) -> List[Dict[str, Any]]:
        """チャット履歴取得（修正版）"""
        try:
            from .models import ChatMessage
            from django.utils.html import escape
            
            session = LocationSession.objects.get(session_id=self.session_id)
            
            # ★修正：全てのメッセージを取得（個人・グループ問わず）
            messages = ChatMessage.objects.filter(
                session=session,
                is_active=True
            ).order_by('-timestamp')[:limit]

            result = []
            for msg in reversed(messages):  # 古い順に並び替え
                result.append({
                    'message_id': str(msg.id),
                    'participant_id': msg.participant_id,
                    'participant_name': escape(msg.participant_name),
                    'message': escape(msg.message),
                    'message_type': msg.message_type,
                    'timestamp': msg.timestamp.isoformat(),
                    'recipient_id': msg.recipient_id,
                    'recipient_name': escape(msg.recipient_name) if msg.recipient_name else '',
                    'is_recent': msg.is_recent(),
                    'formatted_time': msg.get_formatted_time()
                })

            return result

        except Exception as e:
            logger.error(f"Chat history fetch error: {str(e)}")
            return []

    @database_sync_to_async
    def _update_user_typing_status(self, participant_id: str, is_typing: bool):
        """ユーザー入力状態更新"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)
            
            update_data = {
                'is_typing': is_typing,
                'last_updated': timezone.now(),
                'last_seen_at': timezone.now()
            }
            
            if is_typing:
                update_data['typing_started_at'] = timezone.now()
            else:
                update_data['typing_started_at'] = None

            LocationData.objects.filter(
                session=session,
                participant_id=participant_id
            ).update(**update_data)

        except Exception as e:
            logger.error(f"Typing status update error: {str(e)}")

    @database_sync_to_async
    def _add_system_message(self, message: str, participant_id: Optional[str] = None):
        """システムメッセージ追加"""
        try:
            from .models import ChatMessage
            
            session = LocationSession.objects.get(session_id=self.session_id)

            chat_message = ChatMessage.objects.create(
                session=session,
                participant_id=participant_id or 'system',
                participant_name='システム',
                message=message,
                message_type='system',
                ip_address=self.client_ip,
                is_mobile=self.is_mobile
            )

            return {
                'message_id': str(chat_message.id),
                'timestamp': chat_message.timestamp.isoformat()
            }

        except Exception as e:
            logger.error(f"System message save error: {str(e)}")
            return None

    # === チャット関連グループメッセージハンドラー（新規追加） ===

    async def chat_message_broadcast(self, event):
        """グループチャットメッセージブロードキャスト"""
        await self.send_json({
            'type': 'chat_message',
            'message_id': event['message_id'],
            'participant_id': event['participant_id'],
            'participant_name': event['participant_name'],
            'message': event['message'],
            'timestamp': event['timestamp'],
            'message_type': 'group'
        })

    async def user_typing_broadcast(self, event):
        """ユーザー入力中ブロードキャスト"""
        # 自分には送信しない
        if event['participant_id'] != self.participant_id:
            await self.send_json({
                'type': 'user_typing',
                'participant_id': event['participant_id'],
                'participant_name': event['participant_name'],
                'timestamp': event['timestamp']
            })

    async def user_stop_typing_broadcast(self, event):
        """ユーザー入力停止ブロードキャスト"""
        # 自分には送信しない
        if event['participant_id'] != self.participant_id:
            await self.send_json({
                'type': 'user_stop_typing',
                'participant_id': event['participant_id'],
                'participant_name': event['participant_name'],
                'timestamp': event['timestamp'],
                'timeout': event.get('timeout', False)
            })




    # 新規追加：即座フォアグラウンド復帰ハンドラー
    async def _handle_immediate_foreground_return(self, data: Dict[str, Any]):
        """即座フォアグラウンド復帰処理（最優先）"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))
            is_sharing = bool(data.get('is_sharing', False))
            is_mobile = bool(data.get('is_mobile', False))
            page_returning = bool(data.get('page_returning', False))
            priority_update = bool(data.get('priority_update', False))

            self.is_mobile = is_mobile

            logger.info(f"=== 即座フォアグラウンド復帰開始: {participant_id} (sharing: {is_sharing}, mobile: {is_mobile}) ===")

            # 最優先でオンライン状態に復帰
            status = 'sharing' if is_sharing else 'waiting'
            await self._update_participant_status(
                participant_id, participant_name, 
                is_online=True,  # 確実にオンライン
                status=status, 
                is_background=False,  # 確実にフォアグラウンド
                immediate_update=True,
                priority_online=True,  # 最優先オンライン復帰フラグ
                page_returning=page_returning
            )
            
            # 即座にブロードキャスト（他の処理より優先）
            await self._broadcast_locations()
            
            # 確認レスポンス送信
            await self.send_json({
                'type': 'immediate_foreground_confirmed',
                'participant_id': participant_id,
                'is_online': True,
                'is_background': False,
                'status': status,
                'server_time': timezone.now().isoformat(),
                'message': 'フォアグラウンド復帰完了'
            })
            
            logger.info(f"=== 即座フォアグラウンド復帰完了: {participant_id} ===")

        except ValidationError as e:
            logger.error(f"Immediate foreground return validation error: {str(e)}")
            await self._send_error(str(e))
        except Exception as e:
            logger.error(f"Immediate foreground return error: {str(e)}")
            await self._send_error("フォアグラウンド復帰中にエラーが発生しました")

    async def _handle_join(self, data: Dict[str, Any]):
        """参加処理（IP変更対応版）"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            persistent_participant_id = self._validate_participant_id(data.get('persistent_participant_id', participant_id))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))
            session_fingerprint = data.get('session_fingerprint', '')
            is_mobile = bool(data.get('is_mobile', False))
            is_background = bool(data.get('is_background', False))
            initial_status = data.get('initial_status', 'waiting')
            request_existing_check = bool(data.get('request_existing_check', False))
            immediate_online = bool(data.get('immediate_online', False))
            priority_connection = bool(data.get('priority_connection', False))
            page_returning = bool(data.get('page_returning', False))

            self.is_mobile = is_mobile

            if initial_status not in Config.ALLOWED_STATUSES:
                initial_status = 'waiting'

            # 即座オンライン要求がある場合の処理
            if immediate_online or priority_connection:
                logger.info(f"即座オンライン要求: {participant_id} (priority: {priority_connection})")
                is_background = False

            if request_existing_check:
                # 複数の方法で既存参加者を検索
                existing_participant = await self._find_existing_participant(
                    participant_id, persistent_participant_id, session_fingerprint
                )
                
                if existing_participant:
                    self.participant_id = existing_participant['participant_id']
                    ip_changed = existing_participant.get('ip_changed', False)
                    
                    await self._update_participant_status(
                        self.participant_id, existing_participant['participant_name'], 
                        is_online=True, 
                        status=initial_status, 
                        is_background=is_background,
                        immediate_update=immediate_online,
                        priority_online=priority_connection,
                        page_returning=page_returning,
                        update_ip=True  # IP更新フラグ
                    )
                    
                    await self.send_json({
                        'type': 'participant_confirmed',
                        'participant_id': self.participant_id,
                        'is_existing': True,
                        'participant_name': existing_participant['participant_name'],
                        'immediate_online': immediate_online,
                        'is_background': is_background,
                        'ip_changed': ip_changed  # IP変更フラグを追加
                    })
                else:
                    self.participant_id = participant_id
                    await self._update_participant_status(
                        self.participant_id, participant_name, 
                        is_online=True, 
                        status='waiting', 
                        is_background=is_background,
                        immediate_update=immediate_online,
                        priority_online=priority_connection,
                        page_returning=page_returning,
                        persistent_id=persistent_participant_id,  # 永続IDを設定
                        session_fingerprint=session_fingerprint  # フィンガープリントを設定
                    )
                    
                    await self.send_json({
                        'type': 'participant_confirmed',
                        'participant_id': self.participant_id,
                        'is_existing': False,
                        'immediate_online': immediate_online,
                        'is_background': is_background,
                        'ip_changed': False
                    })
            else:
                # 旧形式対応
                self.participant_id = participant_id
                status = 'sharing' if data.get('is_sharing') else 'waiting'
                await self._update_participant_status(
                    self.participant_id, participant_name, 
                    is_online=True, 
                    status=status, 
                    is_background=is_background,
                    immediate_update=immediate_online,
                    priority_online=priority_connection,
                    persistent_id=persistent_participant_id,
                    session_fingerprint=session_fingerprint
                )

            await self._broadcast_locations()

        except ValidationError as e:
            await self._send_error(str(e))

    # === 新規追加：既存参加者検索メソッド ===
    @database_sync_to_async
    def _find_existing_participant(self, participant_id: str, persistent_participant_id: str, 
                                 session_fingerprint: str) -> Optional[Dict[str, Any]]:
        """既存参加者を複数の方法で検索"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)
            cutoff_time = timezone.now() - timedelta(days=7)

            # 検索優先順位：
            # 1. participant_id の完全一致
            # 2. persistent_participant_id の一致
            # 3. session_fingerprint の一致
            # 4. IP アドレスの一致（最後の手段）

            participant = None
            ip_changed = False

            # 1. participant_id での検索
            if participant_id:
                participant = LocationData.objects.filter(
                    session=session,
                    participant_id=participant_id,
                    first_seen__gte=cutoff_time,
                    is_active=True
                ).order_by('-last_updated').first()

                if participant and participant.ip_address != self.client_ip:
                    ip_changed = True

            # 2. persistent_participant_id での検索
            if not participant and persistent_participant_id:
                try:
                    participant = LocationData.objects.filter(
                        session=session,
                        persistent_participant_id=persistent_participant_id,
                        first_seen__gte=cutoff_time,
                        is_active=True
                    ).order_by('-last_updated').first()

                    if participant:
                        ip_changed = participant.ip_address != self.client_ip
                        logger.info(f"Found participant by persistent_id: {persistent_participant_id}, IP changed: {ip_changed}")
                except AttributeError:
                    # persistent_participant_id フィールドが存在しない場合
                    pass

            # 3. session_fingerprint での検索
            if not participant and session_fingerprint:
                try:
                    participant = LocationData.objects.filter(
                        session=session,
                        session_fingerprint=session_fingerprint,
                        first_seen__gte=cutoff_time,
                        is_active=True
                    ).order_by('-last_updated').first()

                    if participant:
                        ip_changed = participant.ip_address != self.client_ip
                        logger.info(f"Found participant by fingerprint: {session_fingerprint}, IP changed: {ip_changed}")
                except AttributeError:
                    # session_fingerprint フィールドが存在しない場合
                    pass

            # 4. IP アドレスでの検索（フォールバック）
            if not participant:
                participant = LocationData.objects.filter(
                    session=session,
                    ip_address=self.client_ip,
                    first_seen__gte=cutoff_time,
                    is_active=True
                ).order_by('-last_updated').first()

                if participant:
                    logger.info(f"Found participant by IP address: {self.client_ip}")

            if participant:
                return {
                    'participant_id': participant.participant_id,
                    'participant_name': participant.participant_name,
                    'is_existing': True,
                    'ip_changed': ip_changed
                }
            
            return None

        except Exception as e:
            logger.error(f"Existing participant lookup error: {str(e)}")
            return None
        
    async def _handle_location_update(self, data: Dict[str, Any]):
        """位置情報更新処理"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))
            latitude, longitude = self._validate_coordinates(data.get('latitude'), data.get('longitude'))
            accuracy = self._validate_accuracy(data.get('accuracy'))

            if not await self._check_session_valid():
                await self.send_json({'type': 'session_expired', 'message': 'Session has expired'})
                return

            await self._save_location_data({
                'participant_id': participant_id,
                'participant_name': participant_name,
                'latitude': latitude,
                'longitude': longitude,
                'accuracy': accuracy,
                'is_background': bool(data.get('is_background', False)),
                'is_online': True,
                'status': 'sharing',
                'has_shared_before': True  # 新規追加
            })

            await self._broadcast_locations()

        except ValidationError as e:
            await self._send_error(str(e))

    async def _handle_background_status_update(self, data: Dict[str, Any]):
        """バックグラウンド状態更新（即座対応版）"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))
            is_background = bool(data.get('is_background', False))
            is_sharing = bool(data.get('is_sharing', False))
            is_mobile = bool(data.get('is_mobile', False))
            page_unloading = bool(data.get('page_unloading', False))
            maintain_active = bool(data.get('maintain_active', False))
            immediate_transition = bool(data.get('immediate_transition', False))

            self.is_mobile = is_mobile

            # 即座移行の場合は遅延なしで処理
            if immediate_transition:
                logger.info(f"Immediate background transition for {participant_id}: {is_background}")
                
                status = 'sharing' if is_sharing else 'waiting'
                await self._update_participant_status(
                    participant_id, participant_name, 
                    is_online=True,
                    status=status, 
                    is_background=is_background,
                    page_unloading=page_unloading,
                    immediate_update=True
                )
                
                # 即座にブロードキャスト
                await self._broadcast_locations()
                return

            # ページ閉じ時の処理
            if page_unloading:
                logger.info(f"Page unloading detected for {participant_id}")
                
                status = 'sharing' if is_sharing else 'waiting'
                await self._update_participant_status(
                    participant_id, participant_name, 
                    is_online=True,
                    status=status, 
                    is_background=True,
                    page_unloading=True,
                    preserve_name=True  # ページ閉じ時は名前保持
                )
                
            else:
                # 通常のバックグラウンド状態変更
                status = 'sharing' if is_sharing else 'waiting'
                await self._update_participant_status(
                    participant_id, participant_name, 
                    is_online=True, 
                    status=status, 
                    is_background=is_background
                )

            await self._broadcast_locations()

        except ValidationError as e:
            await self._send_error(str(e))

    async def _handle_stop_sharing(self, data: Dict[str, Any]):
        """共有停止処理（位置情報保持版）"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))

            # 位置情報は保持したまま、ステータスのみ変更
            await self._update_participant_status(
                participant_id, participant_name, 
                is_online=True, 
                status='waiting',  # 共有停止状態
                clear_location=False,  # 位置情報は保持
                preserve_has_shared=True  # 共有履歴も保持
            )
            await self._broadcast_locations()

        except ValidationError as e:
            await self._send_error(str(e))

    async def _handle_ping(self, data: Dict[str, Any]):
        """Ping処理（last_seen_at更新対応）"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            is_sharing = bool(data.get('is_sharing', False))
            is_background = bool(data.get('is_background', False))
            is_mobile = bool(data.get('is_mobile', False))
            has_position = bool(data.get('has_position', False))

            self.is_mobile = is_mobile

            # 最終確認時刻を更新
            status = 'sharing' if is_sharing else 'waiting'
            await self._update_participant_last_seen(participant_id, status, is_background, has_position)

            await self.send_json({
                'type': 'pong',
                'timestamp': data.get('timestamp'),
                'participant_id': participant_id,
                'server_time': timezone.now().isoformat()
            })

        except ValidationError as e:
            await self._send_error(str(e))

    async def _handle_sync_status(self, data: Dict[str, Any]):
        """状態同期処理"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))
            is_sharing = bool(data.get('is_sharing', False))
            status = data.get('status', 'waiting')

            if status not in Config.ALLOWED_STATUSES:
                status = 'waiting'

            final_status = 'sharing' if (is_sharing and status == 'sharing') else 'waiting'
            clear_location = not (is_sharing and status == 'sharing')

            await self._update_participant_status(
                participant_id, participant_name, is_online=True, 
                status=final_status, clear_location=clear_location
            )
            await self._broadcast_locations()

        except ValidationError as e:
            await self._send_error(str(e))

    async def _handle_offline(self, data: Dict[str, Any]):
        """オフライン処理（名前保持対応）"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))

            # 名前を保持してオフライン化
            await self._update_participant_status(
                participant_id, '', 
                is_online=False, 
                status='stopped', 
                clear_location=False,  # 位置情報は保持
                preserve_name=True  # 名前を保持
            )
            await self._broadcast_locations()

        except ValidationError as e:
            await self._send_error(str(e))

    async def _handle_leave(self, data: Dict[str, Any]):
        """退出処理（重複参加防止版）"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            
            # ★ 追加：退出フラグを設定
            self._is_leaving = True
            
            # 参加者名を取得
            current_participant = await self._get_current_participant_info()
            participant_name = current_participant.get('participant_name', '') if current_participant else ''
            
            logger.info(f"User leaving: {participant_id}")
            
            # 入力状態をクリア
            await self._clear_user_typing(participant_id)
            
            # システムメッセージを追加
            if participant_name:
                system_message = await self._add_system_message(
                    f"{participant_name}が退出しました",
                    participant_id
                )
                
                if system_message:
                    # システムメッセージをブロードキャスト
                    await self.channel_layer.group_send(
                        self.room_group_name,
                        {
                            'type': 'chat_message_broadcast',
                            'message_id': system_message['message_id'],
                            'participant_id': 'system',
                            'participant_name': 'システム',
                            'message': f"{participant_name}が退出しました",
                            'timestamp': system_message['timestamp'],
                            'message_type': 'system'
                        }
                    )
            
            # 参加者を完全削除
            await self._deactivate_participant(participant_id)
            await self._broadcast_locations()
            
            # ★ 修正：レスポンスを送信してから接続を閉じる
            await self.send_json({
                'type': 'leave_confirmed',
                'participant_id': participant_id,
                'message': '退出処理完了'
            })
            
            # 少し遅らせてからWebSocket接続を閉じる
            #import asyncio
            #await asyncio.sleep(0.1)
            await self.close(code=1000, reason='user_leave')
            
        except ValidationError as e:
            await self._send_error(str(e))

    async def _handle_name_update(self, data: Dict[str, Any]):
        """名前更新処理"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))
            await self._update_participant_status(participant_id, participant_name, is_online=True)
            await self._broadcast_locations()
        except ValidationError as e:
            await self._send_error(str(e))

    async def _handle_notification(self, data: Dict[str, Any]):
        """通知処理"""
        try:
            participant_id = self._validate_participant_id(data.get('participant_id'))
            participant_name = self._sanitize_participant_name(data.get('participant_name', ''))
            message = self._sanitize_message(data.get('message', ''))
            notification_type = data.get('notification_type', 'info')

            if notification_type not in Config.ALLOWED_NOTIFICATION_TYPES:
                notification_type = 'info'

            await self.channel_layer.group_send(
                self.room_group_name,
                {
                    'type': 'notification_broadcast',
                    'participant_id': participant_id,
                    'participant_name': participant_name,
                    'message': message,
                    'notification_type': notification_type,
                    'timestamp': timezone.now().isoformat()
                }
            )

        except ValidationError as e:
            await self._send_error(str(e))

    # === 内部処理メソッド ===

    async def _handle_immediate_offline(self):
        """即座オフライン処理"""
        if self.participant_id:
            await self._update_participant_status(
                self.participant_id, '', is_online=False, 
                status='stopped', clear_location=True
            )
            await self._broadcast_locations()

    async def _handle_page_close_disconnect(self):
        """ページ閉じ時の切断処理（12時間遅延）"""
        if self.participant_id:
            # バックグラウンド状態で維持（12時間遅延）
            delay = 43200  # 12時間 = 43200秒
            await self._schedule_delayed_offline(delay, is_page_close=True)

    async def _schedule_delayed_offline(self, delay_seconds: int, is_page_close: bool = False):
        """遅延オフライン処理（名前保持対応版）"""
        def delayed_task():
            time.sleep(delay_seconds)
            try:
                from django.db import connection
                connection.close()  # 新しい接続を使用
                
                session = LocationSession.objects.get(session_id=self.session_id)
                participant = LocationData.objects.filter(
                    session=session, participant_id=self.participant_id
                ).first()

                if participant and participant.is_online:
                    time_diff = (timezone.now() - participant.last_updated).total_seconds()
                    margin = 60 if is_page_close else 30  # ページ閉じの場合はより長い余裕
                    
                    if time_diff >= delay_seconds - margin:
                        # 名前を保持してオフライン化
                        preserved_name = participant.participant_name
                        LocationData.objects.filter(
                            session=session, participant_id=self.participant_id
                        ).update(
                            participant_name=preserved_name,  # 名前を明示的に保持
                            is_online=False,
                            status='stopped',
                            last_updated=timezone.now(),
                            last_seen_at=timezone.now()  # 新規追加
                        )
                        logger.info(f"遅延オフライン実行（名前保持）: {self.participant_id} -> {preserved_name} (page_close: {is_page_close})")

            except Exception as e:
                logger.error(f"Delayed offline error: {str(e)}")

        thread = threading.Thread(target=delayed_task, daemon=True)
        thread.start()

    # === 検証メソッド ===

    def _validate_session_id(self, session_id: str) -> bool:
        """セッションID検証"""
        if not session_id:
            return False
        try:
            uuid.UUID(session_id)
            return True
        except ValueError:
            return False

    def _validate_participant_id(self, participant_id: str) -> str:
        """参加者ID検証"""
        if not participant_id:
            raise ValidationError('参加者IDが必要です')
        try:
            uuid.UUID(participant_id)
            return participant_id
        except ValueError:
            raise ValidationError('無効な参加者IDです')

    def _validate_coordinates(self, latitude, longitude) -> tuple:
        """座標検証"""
        try:
            lat = float(latitude) if latitude is not None else None
            lng = float(longitude) if longitude is not None else None

            if lat is None or lng is None:
                raise ValidationError('緯度・経度が必要です')

            if not (-90 <= lat <= 90) or not (-180 <= lng <= 180):
                raise ValidationError('座標が範囲外です')

            return lat, lng
        except (ValueError, TypeError):
            raise ValidationError('無効な座標形式です')

    def _validate_accuracy(self, accuracy) -> Optional[float]:
        """精度検証"""
        if accuracy is None:
            return None
        try:
            acc = float(accuracy)
            return max(0, min(acc, 10000))  # 0-10km範囲
        except (ValueError, TypeError):
            return None

    def _sanitize_participant_name(self, name: str) -> str:
        """参加者名サニタイズ"""
        if not name:
            return ''
        name = escape(name.strip())
        return name[:Config.MAX_PARTICIPANT_NAME_LENGTH]

    def _sanitize_message(self, message: str) -> str:
        """メッセージサニタイズ"""
        if not message:
            return ''
        message = escape(message.strip())
        return message[:Config.MAX_MESSAGE_LENGTH]

    def _get_client_ip(self) -> str:
        """クライアントIP取得"""
        headers = dict(self.scope.get('headers', []))

        # X-Forwarded-For
        x_forwarded_for = headers.get(b'x-forwarded-for')
        if x_forwarded_for:
            ip = x_forwarded_for.decode().split(',')[0].strip()
            if re.match(r'^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$', ip):
                return ip

        # X-Real-IP
        x_real_ip = headers.get(b'x-real-ip')
        if x_real_ip:
            ip = x_real_ip.decode().strip()
            if re.match(r'^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$', ip):
                return ip

        return self.scope.get('client', ['127.0.0.1', 0])[0]

    async def _check_rate_limit(self) -> bool:
        """レート制限チェック"""
        now = timezone.now()
        if (now - self.last_message_time).total_seconds() >= 60:
            self.message_count = 0
            self.last_message_time = now

        self.message_count += 1
        return self.message_count <= Config.MAX_MESSAGES_PER_MINUTE

    async def _check_connection_limit(self) -> bool:
        """接続数制限チェック"""
        cache_key = f'ws_connections_{self.session_id}'
        connection_count = cache.get(cache_key, 0)

        if connection_count >= Config.MAX_CONNECTIONS_PER_SESSION:
            return False

        cache.set(cache_key, connection_count + 1, 300)
        return True

    # === ユーティリティメソッド ===

    async def _send_error(self, message: str):
        """エラー送信"""
        await self.send_json({'type': 'error', 'message': escape(message)})

    async def send_json(self, data: Dict[str, Any]):
        """JSON送信"""
        try:
            await self.send(text_data=json.dumps(data))
        except Exception as e:
            logger.error(f"JSON send error: {str(e)}")

    async def _broadcast_locations(self):
        """位置情報ブロードキャスト（オフライン参加者も含む）"""
        try:
            locations = await self._get_all_locations()
            await self.channel_layer.group_send(
                self.room_group_name,
                {'type': 'location_broadcast', 'locations': locations}
            )
        except Exception as e:
            logger.error(f"Broadcast error: {str(e)}")

    # === グループメッセージハンドラー ===

    async def location_broadcast(self, event):
        await self.send_json({'type': 'location_update', 'locations': event['locations']})

    async def notification_broadcast(self, event):
        await self.send_json({
            'type': 'notification',
            'participant_id': event['participant_id'],
            'participant_name': event['participant_name'],
            'message': event['message'],
            'notification_type': event['notification_type'],
            'timestamp': event['timestamp']
        })

    # === データベース操作メソッド ===

    @database_sync_to_async
    def _check_session_exists(self) -> bool:
        """セッション存在チェック"""
        try:
            return LocationSession.objects.filter(session_id=self.session_id).exists()
        except Exception:
            return False

    @database_sync_to_async
    def _check_session_valid(self) -> bool:
        """セッション有効性チェック"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)
            return timezone.now() < session.expires_at
        except LocationSession.DoesNotExist:
            return False

    @database_sync_to_async
    def _get_participant_by_ip(self) -> Optional[Dict[str, Any]]:
        """IP別参加者取得（互換性のために保持、内部では新しい検索を使用）"""
        try:
            # 古い形式での検索（フォールバック用）
            session = LocationSession.objects.get(session_id=self.session_id)
            cutoff_time = timezone.now() - timedelta(days=7)

            participant = LocationData.objects.filter(
                session=session,
                ip_address=self.client_ip,
                first_seen__gte=cutoff_time,
                is_active=True
            ).order_by('-last_updated').first()

            if participant:
                return {
                    'participant_id': participant.participant_id,
                    'participant_name': participant.participant_name,
                    'is_existing': True,
                    'ip_changed': False  # IP検索なので変更なし
                }
            return None
        except Exception as e:
            logger.error(f"IP lookup error: {str(e)}")
            return None

    @database_sync_to_async
    def _update_participant_status(self, participant_id: str, participant_name: str, 
                     is_online: bool = True, status: Optional[str] = None,
                     is_background: bool = False, clear_location: bool = False,
                     page_unloading: bool = False, immediate_update: bool = False,
                     priority_online: bool = False, page_returning: bool = False,
                     update_ip: bool = False, persistent_id: Optional[str] = None,
                     session_fingerprint: Optional[str] = None, 
                     preserve_name: bool = False, preserve_has_shared: bool = False):
        """参加者状態更新（名前・共有履歴保持対応版）"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)

            # 既存の参加者情報を取得
            existing_location = LocationData.objects.filter(
                session=session,
                participant_id=participant_id
            ).first()

            # 名前保持ロジック
            if preserve_name and existing_location and existing_location.participant_name:
                # 既存の名前を保持
                final_participant_name = existing_location.participant_name
                logger.info(f"名前を保持: {participant_id} -> {final_participant_name}")
            elif participant_name and participant_name.strip():
                # 新しい名前が提供された場合
                final_participant_name = participant_name.strip()
            elif existing_location and existing_location.participant_name:
                # 既存の名前がある場合はそれを使用
                final_participant_name = existing_location.participant_name
            else:
                # フォールバック
                final_participant_name = f'参加者{participant_id[:4]}'

            defaults = {
                'participant_name': final_participant_name,  # 保持された名前を使用
                'is_online': is_online,
                'is_active': True,
                'is_background': is_background,
                'is_mobile': self.is_mobile,
                'last_updated': timezone.now(),
                'last_seen_at': timezone.now(),  # 新規追加
                'first_seen': timezone.now(),
            }

            # IP更新が必要な場合のみIPアドレスを更新
            if update_ip or not hasattr(self, '_ip_set'):
                defaults['ip_address'] = self.client_ip
                self._ip_set = True

            # 永続IDがある場合は設定
            if persistent_id:
                defaults['persistent_participant_id'] = persistent_id

            # セッションフィンガープリントがある場合は設定
            if session_fingerprint:
                defaults['session_fingerprint'] = session_fingerprint

            if status:
                defaults['status'] = status

            # 共有履歴の保持・更新
            if preserve_has_shared and existing_location:
                # 既存の共有履歴を保持
                defaults['has_shared_before'] = existing_location.has_shared_before
            elif status == 'sharing':
                # 共有開始時は履歴をTrueに
                defaults['has_shared_before'] = True

            if clear_location:
                defaults.update({
                    'latitude': None,
                    'longitude': None,
                    'accuracy': None,
                })
            elif existing_location and not clear_location:
                # 位置情報を保持する場合は既存の値を維持
                defaults.update({
                    'latitude': existing_location.latitude,
                    'longitude': existing_location.longitude,
                    'accuracy': existing_location.accuracy,
                })

            # 優先オンライン復帰の処理
            if priority_online or page_returning:
                defaults.update({
                    'is_online': True,
                    'is_background': False,
                    'last_updated': timezone.now(),
                    'last_seen_at': timezone.now(),
                })
                logger.info(f"優先オンライン復帰処理: {participant_id} (priority: {priority_online}, returning: {page_returning})")

            # 即座更新またはページ閉じ時の処理
            if immediate_update or page_unloading:
                if not priority_online:
                    defaults['is_background'] = True
                if page_unloading and not priority_online:
                    defaults['is_online'] = True
                
                # ページ閉じ時の名前保持ログ
                if page_unloading and preserve_name:
                    logger.info(f"ページ閉じ時の名前保持: {participant_id} -> {final_participant_name}")
                
                logger.info(f"即座状態更新: {participant_id} (immediate: {immediate_update}, page_unloading: {page_unloading}, priority: {priority_online})")

            location, created = LocationData.objects.update_or_create(
                session=session,
                participant_id=participant_id,
                defaults=defaults
            )

            if not created:
                # 既存レコードの名前を確実に保持
                if preserve_name or not participant_name:
                    # 名前保持フラグがある場合、または新しい名前が提供されていない場合
                    location.participant_name = final_participant_name
                elif participant_name and participant_name.strip():
                    # 新しい名前が提供された場合
                    location.participant_name = participant_name.strip()
                
                # IP更新フラグがある場合は更新
                if update_ip:
                    location.ip_address = self.client_ip
                    logger.info(f"IP address updated for {participant_id}: {self.client_ip}")
                
                # 永続IDを設定
                if persistent_id and hasattr(location, 'persistent_participant_id'):
                    location.persistent_participant_id = persistent_id
                    
                # セッションフィンガープリントを設定
                if session_fingerprint and hasattr(location, 'session_fingerprint'):
                    location.session_fingerprint = session_fingerprint

                # last_seen_at の更新
                location.last_seen_at = timezone.now()
                
                location.save()

            # 名前保持の確認ログ
            if preserve_name:
                logger.info(f"名前保持完了: {participant_id} -> {location.participant_name}")

            # 優先オンライン復帰の場合はログ出力
            if priority_online:
                logger.info(f"優先オンライン復帰完了: {participant_id} - online: {location.is_online}, background: {location.is_background}")

        except Exception as e:
            logger.error(f"Participant status update error: {str(e)}")

    @database_sync_to_async
    def _update_participant_last_seen(self, participant_id: str, status: str, is_background: bool, has_position: bool = False):
        """最終確認時刻更新（last_seen_at対応版）"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)
            update_fields = {
                'last_seen_at': timezone.now(),  # 新規追加
                'is_online': True,
                'is_background': is_background,
                'status': status
            }

            # 位置情報がある場合は last_updated も更新
            if has_position:
                update_fields['last_updated'] = timezone.now()

            LocationData.objects.filter(
                session=session,
                participant_id=participant_id
            ).update(**update_fields)

        except Exception as e:
            logger.error(f"Last seen update error: {str(e)}")

    @database_sync_to_async
    def _save_location_data(self, data: Dict[str, Any]):
        """位置情報保存（has_shared_before対応版）"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)

            location, created = LocationData.objects.update_or_create(
                session=session,
                participant_id=data['participant_id'],
                defaults={
                    'participant_name': data['participant_name'],
                    'latitude': data['latitude'],
                    'longitude': data['longitude'],
                    'accuracy': data.get('accuracy'),
                    'last_updated': timezone.now(),
                    'last_seen_at': timezone.now(),  # 新規追加
                    'is_active': True,
                    'is_online': data.get('is_online', True),
                    'is_background': data.get('is_background', False),
                    'is_mobile': self.is_mobile,
                    'status': data.get('status', 'sharing'),
                    'ip_address': self.client_ip,
                    'has_shared_before': data.get('has_shared_before', True),  # 新規追加
                }
            )

            if created:
                location.first_seen = timezone.now()
                location.save()

            return location
        except Exception as e:
            logger.error(f"Location save error: {str(e)}")
            return None

    @database_sync_to_async
    def _get_all_locations(self) -> List[Dict[str, Any]]:
        """全位置情報取得（初回参加者・オフライン参加者対応版）"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)
            
            # アクティブな全参加者を取得（位置情報の有無に関わらず）
            locations = LocationData.objects.filter(
                session=session,
                is_active=True
            ).order_by('-last_updated')

            result = []
            for loc in locations:
                # 位置情報を持っている場合（共有中または共有経験あり）
                has_location = (loc.latitude is not None and 
                              loc.longitude is not None and 
                              loc.latitude != 999.0 and 
                              loc.longitude != 999.0)
                
                # 共有経験がある、または現在オンラインの参加者を表示
                should_display = (
                    getattr(loc, 'has_shared_before', False) or  # 共有経験あり
                    loc.is_online  # 現在オンライン（初回参加者含む）
                )
                
                if should_display:
                    location_data = {
                        'participant_id': loc.participant_id,
                        'participant_name': escape(loc.participant_name or f'参加者{loc.participant_id[:4]}'),
                        'latitude': float(loc.latitude) if has_location else None,
                        'longitude': float(loc.longitude) if has_location else None,
                        'accuracy': float(loc.accuracy) if (has_location and loc.accuracy) else None,
                        'last_updated': loc.last_updated.isoformat(),
                        'last_seen_at': loc.last_seen_at.isoformat() if getattr(loc, 'last_seen_at', None) else None,
                        'is_background': loc.is_background,
                        'is_online': loc.is_online,
                        'is_mobile': getattr(loc, 'is_mobile', False),
                        'status': loc.status,
                        'has_shared_before': getattr(loc, 'has_shared_before', False),
                        'stay_minutes': self._calculate_stay_time(loc),
                    }
                    result.append(location_data)

            return result

        except Exception as e:
            logger.error(f"Location fetch error: {str(e)}")
            return []

    def _calculate_stay_time(self, location_data) -> int:
        """滞在時間計算"""
        try:
            if hasattr(location_data, 'stay_start_time') and location_data.stay_start_time:
                now = timezone.now()
                stay_duration = (now - location_data.stay_start_time).total_seconds() / 60
                return int(stay_duration) + getattr(location_data, 'total_stay_minutes', 0)
            return getattr(location_data, 'total_stay_minutes', 0)
        except Exception:
            return 0

    @database_sync_to_async
    def _deactivate_participant(self, participant_id: str):
        """参加者非アクティブ化"""
        try:
            session = LocationSession.objects.get(session_id=self.session_id)
            LocationData.objects.filter(
                session=session,
                participant_id=participant_id
            ).update(
                is_active=False,
                is_online=False,
                status='stopped',
                latitude=None,
                longitude=None,
                accuracy=None,
                last_updated=timezone.now(),
                last_seen_at=timezone.now()  # 新規追加
            )
        except Exception as e:
            logger.error(f"Participant deactivation error: {str(e)}")


# === Celeryタスク（別ファイルまたは同じファイル内） ===
from celery import shared_task

@shared_task
def cleanup_offline_participants():
    """長期間オフラインの参加者データをクリーンアップ"""
    try:
        # 7日間以上オフラインの参加者を削除
        cutoff_time = timezone.now() - timedelta(days=7)
        
        expired_participants = LocationData.objects.filter(
            is_online=False,
            last_seen_at__lt=cutoff_time
        )
        
        count = expired_participants.count()
        expired_participants.delete()
        
        logger.info(f"オフライン参加者クリーンアップ完了: {count}件削除")
        return f"削除件数: {count}"
        
    except Exception as e:
        logger.error(f"オフライン参加者クリーンアップエラー: {str(e)}")
        return f"エラー: {str(e)}"

@shared_task
def cleanup_expired_sessions():
    """期限切れセッションとその参加者を削除"""
    try:
        # 期限切れセッションを削除（CASCADE で参加者も自動削除）
        expired_sessions = LocationSession.objects.filter(
            expires_at__lt=timezone.now()
        )
        
        count = expired_sessions.count()
        expired_sessions.delete()
        
        logger.info(f"期限切れセッション削除完了: {count}件削除")
        return f"削除件数: {count}"
        
    except Exception as e:
        logger.error(f"期限切れセッション削除エラー: {str(e)}")
        return f"エラー: {str(e)}"