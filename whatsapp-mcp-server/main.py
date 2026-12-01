from typing import List, Dict, Any, Optional
from mcp.server.fastmcp import FastMCP
from whatsapp import (
    search_contacts as whatsapp_search_contacts,
    list_messages as whatsapp_list_messages,
    list_chats as whatsapp_list_chats,
    get_chat as whatsapp_get_chat,
    get_direct_chat_by_contact as whatsapp_get_direct_chat_by_contact,
    get_contact_chats as whatsapp_get_contact_chats,
    get_last_interaction as whatsapp_get_last_interaction,
    get_message_context as whatsapp_get_message_context,
    send_message as whatsapp_send_message,
    send_file as whatsapp_send_file,
    send_audio_message as whatsapp_audio_voice_message,
    download_media as whatsapp_download_media
)

# Initialize FastMCP server
mcp = FastMCP("whatsapp")

@mcp.tool()
def search_contacts(query: str) -> List[Dict[str, Any]]:
    """Search WhatsApp contacts by name or phone number.
    
    Args:
        query: Search term to match against contact names or phone numbers
    """
    contacts = whatsapp_search_contacts(query)
    return contacts

@mcp.tool()
def list_messages(
    after: Optional[str] = None,
    before: Optional[str] = None,
    sender_phone_number: Optional[str] = None,
    chat_jid: Optional[str] = None,
    query: Optional[str] = None,
    limit: int = 20,
    page: int = 0,
    include_context: bool = True,
    context_before: int = 1,
    context_after: int = 1
) -> List[Dict[str, Any]]:
    """Get WhatsApp messages matching specified criteria with optional context.
    
    Args:
        after: Optional ISO-8601 formatted string to only return messages after this date
        before: Optional ISO-8601 formatted string to only return messages before this date
        sender_phone_number: Optional phone number to filter messages by sender
        chat_jid: Optional chat JID to filter messages by chat
        query: Optional search term to filter messages by content
        limit: Maximum number of messages to return (default 20)
        page: Page number for pagination (default 0)
        include_context: Whether to include messages before and after matches (default True)
        context_before: Number of messages to include before each match (default 1)
        context_after: Number of messages to include after each match (default 1)
    """
    messages = whatsapp_list_messages(
        after=after,
        before=before,
        sender_phone_number=sender_phone_number,
        chat_jid=chat_jid,
        query=query,
        limit=limit,
        page=page,
        include_context=include_context,
        context_before=context_before,
        context_after=context_after
    )
    return messages

@mcp.tool()
def list_chats(
    query: Optional[str] = None,
    limit: int = 20,
    page: int = 0,
    include_last_message: bool = True,
    sort_by: str = "last_active"
) -> List[Dict[str, Any]]:
    """Get WhatsApp chats matching specified criteria.
    
    Args:
        query: Optional search term to filter chats by name or JID
        limit: Maximum number of chats to return (default 20)
        page: Page number for pagination (default 0)
        include_last_message: Whether to include the last message in each chat (default True)
        sort_by: Field to sort results by, either "last_active" or "name" (default "last_active")
    """
    chats = whatsapp_list_chats(
        query=query,
        limit=limit,
        page=page,
        include_last_message=include_last_message,
        sort_by=sort_by
    )
    return chats

@mcp.tool()
def get_chat(chat_jid: str, include_last_message: bool = True) -> Dict[str, Any]:
    """Get WhatsApp chat metadata by JID.
    
    Args:
        chat_jid: The JID of the chat to retrieve
        include_last_message: Whether to include the last message (default True)
    """
    chat = whatsapp_get_chat(chat_jid, include_last_message)
    return chat

@mcp.tool()
def get_direct_chat_by_contact(sender_phone_number: str) -> Dict[str, Any]:
    """Get WhatsApp chat metadata by sender phone number.
    
    Args:
        sender_phone_number: The phone number to search for
    """
    chat = whatsapp_get_direct_chat_by_contact(sender_phone_number)
    return chat

@mcp.tool()
def get_contact_chats(jid: str, limit: int = 20, page: int = 0) -> List[Dict[str, Any]]:
    """Get all WhatsApp chats involving the contact.
    
    Args:
        jid: The contact's JID to search for
        limit: Maximum number of chats to return (default 20)
        page: Page number for pagination (default 0)
    """
    chats = whatsapp_get_contact_chats(jid, limit, page)
    return chats

@mcp.tool()
def get_last_interaction(jid: str) -> str:
    """Get most recent WhatsApp message involving the contact.
    
    Args:
        jid: The JID of the contact to search for
    """
    message = whatsapp_get_last_interaction(jid)
    return message

@mcp.tool()
def get_message_context(
    message_id: str,
    before: int = 5,
    after: int = 5
) -> Dict[str, Any]:
    """Get context around a specific WhatsApp message.
    
    Args:
        message_id: The ID of the message to get context for
        before: Number of messages to include before the target message (default 5)
        after: Number of messages to include after the target message (default 5)
    """
    context = whatsapp_get_message_context(message_id, before, after)
    return context

@mcp.tool()
def send_message(
    recipient: str,
    message: str
) -> Dict[str, Any]:
    """Send a WhatsApp message to a person or group. For group chats use the JID.

    Args:
        recipient: The recipient - either a phone number with country code but no + or other symbols,
                 or a JID (e.g., "123456789@s.whatsapp.net" or a group JID like "123456789@g.us")
        message: The message text to send
    
    Returns:
        A dictionary containing success status and a status message
    """
    # Validate input
    if not recipient:
        return {
            "success": False,
            "message": "Recipient must be provided"
        }
    
    # Call the whatsapp_send_message function with the unified recipient parameter
    success, status_message = whatsapp_send_message(recipient, message)
    return {
        "success": success,
        "message": status_message
    }

@mcp.tool()
def send_file(recipient: str, media_path: str) -> Dict[str, Any]:
    """Send a file such as a picture, raw audio, video or document via WhatsApp to the specified recipient. For group messages use the JID.
    
    Args:
        recipient: The recipient - either a phone number with country code but no + or other symbols,
                 or a JID (e.g., "123456789@s.whatsapp.net" or a group JID like "123456789@g.us")
        media_path: The absolute path to the media file to send (image, video, document)
    
    Returns:
        A dictionary containing success status and a status message
    """
    
    # Call the whatsapp_send_file function
    success, status_message = whatsapp_send_file(recipient, media_path)
    return {
        "success": success,
        "message": status_message
    }

@mcp.tool()
def send_audio_message(recipient: str, media_path: str) -> Dict[str, Any]:
    """Send any audio file as a WhatsApp audio message to the specified recipient. For group messages use the JID. If it errors due to ffmpeg not being installed, use send_file instead.
    
    Args:
        recipient: The recipient - either a phone number with country code but no + or other symbols,
                 or a JID (e.g., "123456789@s.whatsapp.net" or a group JID like "123456789@g.us")
        media_path: The absolute path to the audio file to send (will be converted to Opus .ogg if it's not a .ogg file)
    
    Returns:
        A dictionary containing success status and a status message
    """
    success, status_message = whatsapp_audio_voice_message(recipient, media_path)
    return {
        "success": success,
        "message": status_message
    }

@mcp.tool()
def download_media(message_id: str, chat_jid: str) -> Dict[str, Any]:
    """Download media from a WhatsApp message and get the local file path.
    
    Args:
        message_id: The ID of the message containing the media
        chat_jid: The JID of the chat containing the message
    
    Returns:
        A dictionary containing success status, a status message, and the file path if successful
    """
    file_path = whatsapp_download_media(message_id, chat_jid)
    
    if file_path:
        return {
            "success": True,
            "message": "Media downloaded successfully",
            "file_path": file_path
        }
    else:
        return {
            "success": False,
            "message": "Failed to download media"
        }


# ---- Expansion 2026-11-30: A/B local tools + C bridge actions ----
import extra as _extra

@mcp.tool()
def get_unanswered_chats(limit: int = 50) -> List[Dict[str, Any]]:
    """Chats whose last message is not from me (waiting for my reply)."""
    return _extra.get_unanswered_chats(limit=limit)

@mcp.tool()
def get_unread_chats(limit: int = 50) -> Dict[str, Any]:
    """LIMITED: local store has no read flag; approximated by unanswered chats, with the limitation stated in the result."""
    return _extra.get_unread_chats(limit=limit)

@mcp.tool()
def list_pendings(min_age_hours: float = 0, limit: int = 50) -> List[Dict[str, Any]]:
    """Direct chats waiting for a reply (clients without an answer), oldest first."""
    return _extra.list_pendings(min_age_hours=min_age_hours, limit=limit)

@mcp.tool()
def get_contact(query: str) -> Dict[str, Any]:
    """Local contact details (jid, number, name, message count) for a name/number/JID."""
    return _extra.get_contact(query)

@mcp.tool()
def export_chat(chat_jid: str) -> Dict[str, Any]:
    """Export a full chat to a .txt file; returns the file path and message count."""
    return _extra.export_chat(chat_jid)

@mcp.tool()
def chat_stats(chat_jid: Optional[str] = None) -> Dict[str, Any]:
    """Message statistics: totals, per sender, top hours, top words, media counts. Omit chat_jid for global stats."""
    return _extra.chat_stats(chat_jid)

@mcp.tool()
def search_media(chat_jid: Optional[str] = None, media_type: Optional[str] = None, limit: int = 50) -> List[Dict[str, Any]]:
    """List media messages (image/video/audio/document) with dates, optionally filtered by chat and type."""
    return _extra.search_media(chat_jid=chat_jid, media_type=media_type, limit=limit)

@mcp.tool()
def get_writing_style(chat_jid: Optional[str] = None, sample: int = 500) -> Dict[str, Any]:
    """Stats about my own writing style from my sent messages."""
    return _extra.get_writing_style(chat_jid=chat_jid, sample=sample)

@mcp.tool()
def view_media(message_id: str, chat_jid: str) -> Dict[str, Any]:
    """Download a media message and return its local path/kind/size so the file can be opened and viewed."""
    return _extra.view_media(message_id, chat_jid)

@mcp.tool()
def transcribe_audio(message_id: str, chat_jid: str) -> Dict[str, Any]:
    """Transcribe an audio message. LIMITED on this VM: no local STT engine installed; returns the limitation honestly when unavailable."""
    return _extra.transcribe_audio(message_id, chat_jid)

@mcp.tool()
def schedule_message(recipient: str, message: str, send_at: str, timezone: str = "Africa/Maputo") -> Dict[str, Any]:
    """Store a message to be sent at send_at (ISO time) in the local schedule file. NOTE: this tool only records it; dispatch needs a runner calling send_message at that time."""
    return _extra.schedule_message(recipient, message, send_at, timezone)

@mcp.tool()
def list_scheduled_messages() -> List[Dict[str, Any]]:
    """List locally scheduled messages."""
    return _extra.list_scheduled_messages()

@mcp.tool()
def get_recent_events(limit: int = 50) -> Dict[str, Any]:
    """Recent bridge events: incoming calls, delivery/read receipts, message revocations, poll votes, presence."""
    return _extra.get_recent_events(limit=limit)

# ---- C: bridge actions (generic wrappers over /api/action) ----

@mcp.tool()
def get_session_status() -> Dict[str, Any]:
    """Live bridge session status: connected, logged in, own number."""
    return _extra.api_action("get_session_status")

@mcp.tool()
def send_message_ex(recipient: str, message: str) -> Dict[str, Any]:
    """Send a text message and return its WhatsApp message ID (needed for edit/revoke/react tests)."""
    return _extra.api_action("send_message_ex", recipient=recipient, message=message)

@mcp.tool()
def send_reaction(chat_jid: str, message_id: str, reaction: str, sender: str = "") -> Dict[str, Any]:
    """React with an emoji to a message. sender = JID of the original message author (needed in groups)."""
    return _extra.api_action("send_reaction", chat_jid=chat_jid, message_id=message_id, reaction=reaction, sender=sender)

@mcp.tool()
def mark_messages_read(chat_jid: str, message_ids: List[str], sender: str = "") -> Dict[str, Any]:
    """Mark messages as read. sender = JID of the messages' author (groups)."""
    return _extra.api_action("mark_messages_read", chat_jid=chat_jid, message_ids=message_ids, sender=sender)

@mcp.tool()
def mark_as_unread(chat_jid: str) -> Dict[str, Any]:
    """Mark a chat as unread (app state; syncs to the phone list)."""
    return _extra.api_action("mark_as_unread", chat_jid=chat_jid)

@mcp.tool()
def edit_message(chat_jid: str, message_id: str, new_text: str) -> Dict[str, Any]:
    """Edit a message I sent (WhatsApp edit window applies)."""
    return _extra.api_action("edit_message", chat_jid=chat_jid, message_id=message_id, new_text=new_text)

@mcp.tool()
def revoke_message(chat_jid: str, message_id: str) -> Dict[str, Any]:
    """Delete a message for everyone (revoke)."""
    return _extra.api_action("revoke_message", chat_jid=chat_jid, message_id=message_id)

@mcp.tool()
def send_poll(chat_jid: str, question: str, options: List[str], selectable_count: int = 1) -> Dict[str, Any]:
    """Create a poll in a chat/group; returns the poll message ID."""
    return _extra.api_action("send_poll", chat_jid=chat_jid, question=question, options=options, selectable_count=selectable_count)

@mcp.tool()
def get_poll_results(poll_id: str) -> Dict[str, Any]:
    """Tally votes for a poll created by this bridge (votes are captured from bridge events)."""
    return _extra.api_action("get_poll_results", poll_id=poll_id)

@mcp.tool()
def reply_with_quote(chat_jid: str, quoted_message_id: str, quoted_text: str, message: str, quoted_sender: str = "") -> Dict[str, Any]:
    """Reply quoting a specific message."""
    return _extra.api_action("reply_with_quote", chat_jid=chat_jid, quoted_message_id=quoted_message_id, quoted_text=quoted_text, message=message, quoted_sender=quoted_sender)

@mcp.tool()
def forward_message(chat_jid: str, message_id: str, target_jid: str) -> Dict[str, Any]:
    """Forward a text message stored locally to another chat (text only; media is not in the local store as protobuf)."""
    return _extra.api_action("forward_message", chat_jid=chat_jid, message_id=message_id, target_jid=target_jid)

@mcp.tool()
def send_chat_presence(chat_jid: str, state: str = "composing", media: str = "text") -> Dict[str, Any]:
    """Show typing/recording presence in a chat. state: composing|paused, media: text|audio."""
    return _extra.api_action("send_chat_presence", chat_jid=chat_jid, state=state, media=media)

@mcp.tool()
def send_presence(state: str = "available") -> Dict[str, Any]:
    """Set my presence: available|unavailable."""
    return _extra.api_action("send_presence", state=state)

@mcp.tool()
def subscribe_presence(jid: str) -> Dict[str, Any]:
    """Subscribe to a contact's presence updates (logged as bridge events)."""
    return _extra.api_action("subscribe_presence", jid=jid)

@mcp.tool()
def get_group_info(chat_jid: str) -> Dict[str, Any]:
    """Full group info including participants with phone numbers and admin flags."""
    return _extra.api_action("get_group_info", chat_jid=chat_jid)

@mcp.tool()
def get_joined_groups() -> Dict[str, Any]:
    """All groups this number is a member of."""
    return _extra.api_action("get_joined_groups")

@mcp.tool()
def list_owned_groups() -> Dict[str, Any]:
    """Groups CREATED/OWNED by this number (owner == me), resolved locally via the whatsmeow LID map."""
    return _extra.list_owned_groups()


@mcp.tool()
def get_message_receipts(message_id: str = "", chat_jid: str = "", limit: int = 50) -> Dict[str, Any]:
    """Who saw/read my messages (delivered/read/played receipts), in groups and direct chats.

    Built from the bridge's live receipt events; in groups each reader is
    resolved to phone/name when possible. Only covers messages since
    event capture started (2026-11-30 expansion).
    """
    return _extra.get_message_receipts(message_id=message_id, chat_jid=chat_jid, limit=limit)


@mcp.tool()
def get_sub_groups(chat_jid: str) -> Dict[str, Any]:
    """Sub-groups of a community."""
    return _extra.api_action("get_sub_groups", chat_jid=chat_jid)


@mcp.tool()
def get_linked_groups_participants(chat_jid: str) -> Dict[str, Any]:
    """All participants across a community's linked groups."""
    return _extra.api_action("get_linked_groups_participants", chat_jid=chat_jid)


@mcp.tool()
def link_group(parent_jid: str, child_jid: str) -> Dict[str, Any]:
    """Link a group into a community (admin action)."""
    return _extra.api_action("link_group", parent_jid=parent_jid, child_jid=child_jid)


@mcp.tool()
def unlink_group(parent_jid: str, child_jid: str) -> Dict[str, Any]:
    """Remove a group from a community (admin action)."""
    return _extra.api_action("unlink_group", parent_jid=parent_jid, child_jid=child_jid)


@mcp.tool()
def join_group_with_invite(chat_jid: str, code: str, inviter: str = "", expiration: int = 0) -> Dict[str, Any]:
    """Accept a direct group invite (not a public link)."""
    return _extra.api_action("join_group_with_invite", chat_jid=chat_jid, code=code, inviter=inviter, expiration=expiration)


@mcp.tool()
def remove_group_photo(chat_jid: str) -> Dict[str, Any]:
    """Remove a group's photo (admin action)."""
    return _extra.api_action("remove_group_photo", chat_jid=chat_jid)


@mcp.tool()
def get_newsletter_invite_link(jid: str) -> Dict[str, Any]:
    """Invite link (whatsapp.com/channel/...) of a channel."""
    return _extra.get_newsletter_invite_link(jid)


@mcp.tool()
def get_group_invite_link(chat_jid: str, reset: bool = False) -> Dict[str, Any]:
    """Get (or reset) a group's invite link."""
    return _extra.api_action("get_group_invite_link", chat_jid=chat_jid, reset=reset)

@mcp.tool()
def get_group_info_from_link(link: str) -> Dict[str, Any]:
    """Group info from an invite link (chat.whatsapp.com/...)."""
    return _extra.api_action("get_group_info_from_link", link=link)

@mcp.tool()
def create_group(name: str, participants: List[str], is_announce: bool = False, is_locked: bool = False, join_approval: bool = False, member_add_mode: str = "", disappearing_timer: int = 0, is_parent: bool = False, linked_parent_jid: str = "") -> Dict[str, Any]:
    """Create a group (or community with is_parent) with admin options set at creation.

    member_add_mode: "" (default), "admin_add" or "all_member_add".
    disappearing_timer: seconds (0 = off). linked_parent_jid creates the group inside a community.
    """
    return _extra.api_action("create_group", name=name, participants=participants, is_announce=is_announce, is_locked=is_locked, join_approval=join_approval, member_add_mode=member_add_mode, disappearing_timer=disappearing_timer, is_parent=is_parent, linked_parent_jid=linked_parent_jid)

@mcp.tool()
def leave_group(chat_jid: str) -> Dict[str, Any]:
    """Leave a group."""
    return _extra.api_action("leave_group", chat_jid=chat_jid)

@mcp.tool()
def join_group_with_link(link: str) -> Dict[str, Any]:
    """Join a group from an invite link."""
    return _extra.api_action("join_group_with_link", link=link)

@mcp.tool()
def update_group_participants(chat_jid: str, participants: List[str], action: str) -> Dict[str, Any]:
    """Add/remove/promote/demote group participants. action: add|remove|promote|demote."""
    return _extra.api_action("update_group_participants", chat_jid=chat_jid, participants=participants, action=action)

@mcp.tool()
def set_group_name(chat_jid: str, name: str) -> Dict[str, Any]:
    """Rename a group (must be allowed for me in that group)."""
    return _extra.api_action("set_group_name", chat_jid=chat_jid, name=name)

@mcp.tool()
def set_group_description(chat_jid: str, description: str) -> Dict[str, Any]:
    """Set a group's description."""
    return _extra.api_action("set_group_description", chat_jid=chat_jid, description=description)

@mcp.tool()
def set_group_photo(chat_jid: str, media_path: str = "") -> Dict[str, Any]:
    """Set a group's photo from a local image file (empty path removes it)."""
    return _extra.api_action("set_group_photo", chat_jid=chat_jid, media_path=media_path)

@mcp.tool()
def set_group_announce(chat_jid: str, announce: bool) -> Dict[str, Any]:
    """Set announce mode (only admins can send) on/off."""
    return _extra.api_action("set_group_announce", chat_jid=chat_jid, announce=announce)

@mcp.tool()
def set_group_locked(chat_jid: str, locked: bool) -> Dict[str, Any]:
    """Lock/unlock group info editing to admins."""
    return _extra.api_action("set_group_locked", chat_jid=chat_jid, locked=locked)

@mcp.tool()
def set_group_join_approval(chat_jid: str, approval_required: bool) -> Dict[str, Any]:
    """Set whether joining the group needs admin approval."""
    return _extra.api_action("set_group_join_approval", chat_jid=chat_jid, approval_required=approval_required)

@mcp.tool()
def set_group_member_add_mode(chat_jid: str, mode: str = "admin_add") -> Dict[str, Any]:
    """Who can add members: admin_add|all_member_add."""
    return _extra.api_action("set_group_member_add_mode", chat_jid=chat_jid, mode=mode)

@mcp.tool()
def get_group_requests(chat_jid: str) -> Dict[str, Any]:
    """Pending join requests for a group."""
    return _extra.api_action("get_group_requests", chat_jid=chat_jid)

@mcp.tool()
def update_group_requests(chat_jid: str, participants: List[str], action: str) -> Dict[str, Any]:
    """Approve/reject group join requests. action: approve|reject."""
    return _extra.api_action("update_group_requests", chat_jid=chat_jid, participants=participants, action=action)

@mcp.tool()
def is_on_whatsapp(phones: List[str]) -> Dict[str, Any]:
    """Check whether phone numbers (with country code) are on WhatsApp."""
    return _extra.api_action("is_on_whatsapp", phones=phones)

@mcp.tool()
def get_user_info(jid: str) -> Dict[str, Any]:
    """User info for a JID/number: status text, picture id, verified name, devices, LID."""
    return _extra.api_action("get_user_info", jid=jid)

@mcp.tool()
def get_profile_picture(jid: str) -> Dict[str, Any]:
    """Profile picture URL/info for a JID/number."""
    return _extra.api_action("get_profile_picture", jid=jid)

@mcp.tool()
def get_business_profile(jid: str) -> Dict[str, Any]:
    """Business profile (address, email, categories) for a JID/number, if any."""
    return _extra.api_action("get_business_profile", jid=jid)

@mcp.tool()
def get_user_devices(jid: str) -> Dict[str, Any]:
    """Linked devices known for a contact."""
    return _extra.api_action("get_user_devices", jid=jid)

@mcp.tool()
def get_contact_qr_link(revoke: bool = False) -> Dict[str, Any]:
    """My own contact QR link (optionally revoke/regenerate it)."""
    return _extra.api_action("get_contact_qr_link", revoke=revoke)

@mcp.tool()
def resolve_contact_qr(code: str) -> Dict[str, Any]:
    """Resolve a contact QR code/link to a JID."""
    return _extra.api_action("resolve_contact_qr", code=code)

@mcp.tool()
def post_status(message: str) -> Dict[str, Any]:
    """Post a text Status. PUBLIC action: use only with explicit user approval."""
    return _extra.api_action("post_status", message=message)

@mcp.tool()
def set_profile_status_text(text: str) -> Dict[str, Any]:
    """Set my profile 'about' status text."""
    return _extra.api_action("set_profile_status_text", text=text)

@mcp.tool()
def get_status_privacy() -> Dict[str, Any]:
    """Who can see my Status (type + list)."""
    return _extra.api_action("get_status_privacy")

@mcp.tool()
def get_newsletter_info(jid: str = "", invite: str = "") -> Dict[str, Any]:
    """Newsletter/channel info by JID or invite key."""
    return _extra.api_action("get_newsletter_info", jid=jid, invite=invite)

@mcp.tool()
def follow_newsletter(jid: str) -> Dict[str, Any]:
    """Follow a newsletter/channel."""
    return _extra.api_action("follow_newsletter", jid=jid)

@mcp.tool()
def unfollow_newsletter(jid: str) -> Dict[str, Any]:
    """Unfollow a newsletter/channel."""
    return _extra.api_action("unfollow_newsletter", jid=jid)

@mcp.tool()
def get_subscribed_newsletters() -> Dict[str, Any]:
    """Newsletters/channels this number follows."""
    return _extra.api_action("get_subscribed_newsletters")

@mcp.tool()
def pin_chat(chat_jid: str, pin: bool = True) -> Dict[str, Any]:
    """Pin or unpin a chat in the chat list (app state)."""
    return _extra.api_action("pin_chat", chat_jid=chat_jid, pin=pin)


@mcp.tool()
def archive_chat(chat_jid: str, archive: bool = True) -> Dict[str, Any]:
    """Archive or unarchive a chat (app state)."""
    return _extra.api_action("archive_chat", chat_jid=chat_jid, archive=archive)


@mcp.tool()
def mute_chat(chat_jid: str, mute: bool = True, duration_hours: int = 0) -> Dict[str, Any]:
    """Mute/unmute a chat or group. duration_hours=0 means forever."""
    return _extra.api_action("mute_chat", chat_jid=chat_jid, mute=mute, duration_hours=duration_hours)


@mcp.tool()
def star_message(chat_jid: str, message_id: str, starred: bool = True, sender_jid: str = "", from_me: bool = False) -> Dict[str, Any]:
    """Star or unstar a message."""
    return _extra.api_action("star_message", chat_jid=chat_jid, message_id=message_id, starred=starred, sender_jid=sender_jid, from_me=from_me)


@mcp.tool()
def delete_chat(chat_jid: str) -> Dict[str, Any]:
    """Delete a whole chat from my list (app state). DESTRUCTIVE: only with the user's explicit order."""
    return _extra.api_action("delete_chat", chat_jid=chat_jid)


@mcp.tool()
def set_push_name(name: str) -> Dict[str, Any]:
    """Change my own WhatsApp profile name."""
    return _extra.api_action("set_push_name", name=name)


@mcp.tool()
def create_label(label_id: str, name: str, color: int = 0) -> Dict[str, Any]:
    """Create or edit a WhatsApp Business label."""
    return _extra.api_action("create_label", label_id=label_id, name=name, color=color)


@mcp.tool()
def delete_label(label_id: str) -> Dict[str, Any]:
    """Delete a label."""
    return _extra.api_action("delete_label", label_id=label_id)


@mcp.tool()
def label_chat(chat_jid: str, label_id: str, labeled: bool = True) -> Dict[str, Any]:
    """Apply or remove a label on a chat."""
    return _extra.api_action("label_chat", chat_jid=chat_jid, label_id=label_id, labeled=labeled)


@mcp.tool()
def label_message(chat_jid: str, label_id: str, message_id: str, labeled: bool = True) -> Dict[str, Any]:
    """Apply or remove a label on a message."""
    return _extra.api_action("label_message", chat_jid=chat_jid, label_id=label_id, message_id=message_id, labeled=labeled)


@mcp.tool()
def vote_in_poll(chat_jid: str, message_id: str, poll_creator_jid: str, options: List[str], poll_from_me: bool = False) -> Dict[str, Any]:
    """Vote in a poll, choosing option names exactly as written in the poll."""
    return _extra.api_action("vote_in_poll", chat_jid=chat_jid, message_id=message_id, poll_creator_jid=poll_creator_jid, options=options, poll_from_me=poll_from_me)


@mcp.tool()
def send_location(chat_jid: str, latitude: float, longitude: float, name: str = "", address: str = "") -> Dict[str, Any]:
    """Send a location pin to a chat."""
    return _extra.api_action("send_location", chat_jid=chat_jid, latitude=latitude, longitude=longitude, name=name, address=address)


@mcp.tool()
def send_contact(chat_jid: str, display_name: str, vcard: str) -> Dict[str, Any]:
    """Send a contact card (vCard 3.0 text) to a chat."""
    return _extra.api_action("send_contact", chat_jid=chat_jid, display_name=display_name, vcard=vcard)


@mcp.tool()
def pin_message(chat_jid: str, message_id: str, pin: bool = True, sender_jid: str = "", from_me: bool = False) -> Dict[str, Any]:
    """Pin or unpin a message inside a chat."""
    return _extra.api_action("pin_message", chat_jid=chat_jid, message_id=message_id, pin=pin, sender_jid=sender_jid, from_me=from_me)


@mcp.tool()
def send_event(chat_jid: str, name: str, start_time: int, description: str = "", end_time: int = 0, location_name: str = "") -> Dict[str, Any]:
    """Create a WhatsApp event in a group (start_time = unix seconds)."""
    return _extra.api_action("send_event", chat_jid=chat_jid, name=name, start_time=start_time, description=description, end_time=end_time, location_name=location_name)


@mcp.tool()
def send_sticker(chat_jid: str, media_path: str) -> Dict[str, Any]:
    """Send a sticker (.webp file) to a chat."""
    return _extra.api_action("send_sticker", chat_jid=chat_jid, media_path=media_path)


@mcp.tool()
def send_view_once(chat_jid: str, media_path: str, caption: str = "") -> Dict[str, Any]:
    """Send view-once media (image .jpg/.png or video .mp4)."""
    return _extra.api_action("send_view_once", chat_jid=chat_jid, media_path=media_path, caption=caption)


@mcp.tool()
def post_status_media(media_path: str, caption: str = "") -> Dict[str, Any]:
    """Post a photo/video status. PUBLIC: only with the user's explicit order."""
    return _extra.api_action("post_status_media", media_path=media_path, caption=caption)


@mcp.tool()
def reject_call(caller_jid: str, call_id: str) -> Dict[str, Any]:
    """Reject an incoming WhatsApp call (call_id from recent events)."""
    return _extra.api_action("reject_call", caller_jid=caller_jid, call_id=call_id)


@mcp.tool()
def get_order_details(order_id: str, token: str) -> Dict[str, Any]:
    """Details of a WhatsApp Business order message."""
    return _extra.api_action("get_order_details", order_id=order_id, token=token)


@mcp.tool()
def resolve_business_message_link(code: str) -> Dict[str, Any]:
    """Resolve a business message link code (from a wa.me/message/... link)."""
    return _extra.api_action("resolve_business_message_link", code=code)


@mcp.tool()
def get_bot_list() -> Dict[str, Any]:
    """List Meta AI bots available to this account, with profiles."""
    return _extra.api_action("get_bot_list")


@mcp.tool()
def fetch_sticker_pack(pack_id: str) -> Dict[str, Any]:
    """Fetch info about a sticker pack by its ID."""
    return _extra.api_action("fetch_sticker_pack", pack_id=pack_id)


@mcp.tool()
def update_newsletter(jid: str, name: str = "", description: str = "") -> Dict[str, Any]:
    """Edit the name and/or description of MY channel. Only with the user's explicit order."""
    return _extra.api_action("update_newsletter", jid=jid, name=name, description=description)


@mcp.tool()
def get_newsletter_subscribers(jid: str, count: int = 50) -> Dict[str, Any]:
    """Subscribers of my channel (owner view)."""
    return _extra.api_action("get_newsletter_subscribers", jid=jid, count=count)


@mcp.tool()
def get_recommended_newsletters(country_codes: List[str] = [], limit: int = 20) -> Dict[str, Any]:
    """Channels recommended by WhatsApp for the given country codes (e.g. ["MZ"])."""
    return _extra.api_action("get_recommended_newsletters", country_codes=country_codes, limit=limit)


@mcp.tool()
def set_profile_photo(media_path: str = "", remove: bool = False) -> Dict[str, Any]:
    """Set or remove MY OWN WhatsApp profile photo."""
    return _extra.api_action("set_profile_photo", media_path=media_path, remove=remove)


@mcp.tool()
def create_newsletter(name: str, description: str = "", picture_path: str = "") -> Dict[str, Any]:
    """Create a newsletter/channel. PUBLIC action: use only with explicit user approval."""
    return _extra.api_action("create_newsletter", name=name, description=description, picture_path=picture_path)

@mcp.tool()
def get_newsletter_messages(jid: str, count: int = 20, before: int = 0) -> Dict[str, Any]:
    """Read posts of a WhatsApp channel (text, views, forwards, reaction counts)."""
    return _extra.api_action("get_newsletter_messages", jid=jid, count=count, before=before)


@mcp.tool()
def get_newsletter_message_updates(jid: str, count: int = 20) -> Dict[str, Any]:
    """Latest view/reaction updates for a channel's posts."""
    return _extra.api_action("get_newsletter_message_updates", jid=jid, count=count)


@mcp.tool()
def newsletter_mark_viewed(jid: str, server_ids: List[str]) -> Dict[str, Any]:
    """Mark channel posts as viewed (server_ids from get_newsletter_messages)."""
    return _extra.api_action("newsletter_mark_viewed", jid=jid, server_ids=server_ids)


@mcp.tool()
def newsletter_send_reaction(jid: str, server_id: int, reaction: str, message_id: str = "") -> Dict[str, Any]:
    """React with an emoji to a channel post."""
    return _extra.api_action("newsletter_send_reaction", jid=jid, server_id=server_id, reaction=reaction, message_id=message_id)


@mcp.tool()
def newsletter_toggle_mute(jid: str, mute: bool) -> Dict[str, Any]:
    """Mute or unmute a channel."""
    return _extra.api_action("newsletter_toggle_mute", jid=jid, mute=mute)


@mcp.tool()
def newsletter_subscribe_live_updates(jid: str) -> Dict[str, Any]:
    """Subscribe to live view/reaction updates of a channel."""
    return _extra.api_action("newsletter_subscribe_live_updates", jid=jid)


@mcp.tool()
def send_newsletter_message(jid: str, message: str) -> Dict[str, Any]:
    """Post a text message to MY OWN channel. PUBLIC: only with the user's explicit order."""
    return _extra.api_action("send_newsletter_message", jid=jid, message=message)


@mcp.tool()
def get_privacy_settings() -> Dict[str, Any]:
    """My privacy settings (last seen, profile photo, groups, read receipts, online...)."""
    return _extra.api_action("get_privacy_settings")

@mcp.tool()
def set_privacy_setting(name: str, value: str) -> Dict[str, Any]:
    """Set one privacy setting. name e.g. last_seen|profile|status|group_add|read_receipts; value e.g. all|contacts|none."""
    return _extra.api_action("set_privacy_setting", name=name, value=value)

@mcp.tool()
def get_blocklist() -> Dict[str, Any]:
    """My blocklist."""
    return _extra.api_action("get_blocklist")

@mcp.tool()
def update_blocklist(jid: str, action: str) -> Dict[str, Any]:
    """Block or unblock a contact. action: block|unblock."""
    return _extra.api_action("update_blocklist", jid=jid, action=action)

@mcp.tool()
def set_disappearing_timer(chat_jid: str, seconds: int) -> Dict[str, Any]:
    """Set disappearing-messages timer for a chat (0 = off, 86400 = 24h, 604800 = 7d, 7776000 = 90d)."""
    return _extra.api_action("set_disappearing_timer", chat_jid=chat_jid, seconds=seconds)

@mcp.tool()
def set_default_disappearing_timer(seconds: int) -> Dict[str, Any]:
    """Set the default disappearing-messages timer for new chats."""
    return _extra.api_action("set_default_disappearing_timer", seconds=seconds)


# ---- Phase A (2026-12-01): local-store analytics, read-only ----
# All of these read the LOCAL store (messages.db) only — coverage depends on
# bridge sync history — except get_group_admin_directory (live read).

@mcp.tool()
def search_all_conversations(query: str, chat_jid: Optional[str] = None, sender: Optional[str] = None, date_from: Optional[str] = None, date_to: Optional[str] = None, limit: int = 30) -> List[Dict[str, Any]]:
    """Search message text across ALL chats in the LOCAL store (messages.db). Returns chat name/jid, sender, timestamp and a snippet. Coverage depends on bridge sync history."""
    return _extra.search_all_conversations(query, chat_jid=chat_jid, sender=sender, date_from=date_from, date_to=date_to, limit=limit)

@mcp.tool()
def get_business_followup_queue(days_back: int = 7, inactivity_hours: float = 24, limit: int = 30) -> Dict[str, Any]:
    """DM chats (no groups/channels/status) in the LOCAL store whose last message is from the other side and has been waiting at least inactivity_hours: who is waiting for a business reply, and for how long."""
    return _extra.get_business_followup_queue(days_back=days_back, inactivity_hours=inactivity_hours, limit=limit)

@mcp.tool()
def generate_daily_business_digest(date: Optional[str] = None) -> Dict[str, Any]:
    """Daily digest from the LOCAL store: messages received/sent, active chats, unanswered DMs and busiest chats for one day (default today). Local-store based; coverage depends on sync."""
    return _extra.generate_daily_business_digest(date=date)

@mcp.tool()
def detect_customer_purchase_intent(days_back: int = 7, limit: int = 30) -> Dict[str, Any]:
    """Detect buying signals in incoming messages using KEYWORD RULES ONLY (no AI): preço, quanto custa, quero comprar, encomenda, pagamento, M-Pesa, e-Mola, price, buy, order... Reads the LOCAL store; a match is a keyword hit, not proof of intent."""
    return _extra.detect_customer_purchase_intent(days_back=days_back, limit=limit)

@mcp.tool()
def get_sender_message_statistics(chat_jid: str, days_back: int = 30) -> Dict[str, Any]:
    """Message counts per sender in one chat, from the LOCAL store."""
    return _extra.get_sender_message_statistics(chat_jid, days_back=days_back)

@mcp.tool()
def get_message_type_distribution(chat_jid: Optional[str] = None, days_back: int = 30) -> Dict[str, Any]:
    """Counts by message type (text/image/video/audio/document/sticker) in the LOCAL store, for one chat or all chats."""
    return _extra.get_message_type_distribution(chat_jid=chat_jid, days_back=days_back)

@mcp.tool()
def get_keyword_frequency_report(keywords: List[str], days_back: int = 30) -> Dict[str, Any]:
    """Count how many messages in the LOCAL store mention each keyword."""
    return _extra.get_keyword_frequency_report(keywords, days_back=days_back)

@mcp.tool()
def get_activity_hour_heatmap(chat_jid: Optional[str] = None, days_back: int = 30) -> Dict[str, Any]:
    """Message counts by hour of day (0-23) and by weekday, from the LOCAL store."""
    return _extra.get_activity_hour_heatmap(chat_jid=chat_jid, days_back=days_back)

@mcp.tool()
def get_link_domain_statistics(chat_jid: Optional[str] = None, days_back: int = 30) -> Dict[str, Any]:
    """Top domains of URLs shared in messages (LOCAL store), top 20."""
    return _extra.get_link_domain_statistics(chat_jid=chat_jid, days_back=days_back)

@mcp.tool()
def get_longest_conversations(days_back: int = 30, limit: int = 20) -> List[Dict[str, Any]]:
    """Chats ranked by number of messages in the period, from the LOCAL store."""
    return _extra.get_longest_conversations(days_back=days_back, limit=limit)

@mcp.tool()
def get_silent_chats_report(inactive_days: int = 14, limit: int = 30) -> Dict[str, Any]:
    """Chats whose last message is older than inactive_days, from the LOCAL store."""
    return _extra.get_silent_chats_report(inactive_days=inactive_days, limit=limit)

@mcp.tool()
def get_group_participation_ranking(group_jid: str, days_back: int = 30) -> Dict[str, Any]:
    """Senders ranked by message count (with share %) in a group, from the LOCAL store."""
    return _extra.get_group_participation_ranking(group_jid, days_back=days_back)

@mcp.tool()
def export_chat_to_csv(chat_jid: str, limit: int = 500) -> Dict[str, Any]:
    """Export a chat's latest messages from the LOCAL store to a CSV file under ~/workspace/whatsapp-mcp/exports/; returns path and row count."""
    return _extra.export_chat_to_csv(chat_jid, limit=limit)

@mcp.tool()
def export_chat_to_json(chat_jid: str, limit: int = 500) -> Dict[str, Any]:
    """Export a chat's latest messages from the LOCAL store to a JSON file under ~/workspace/whatsapp-mcp/exports/; returns path and row count."""
    return _extra.export_chat_to_json(chat_jid, limit=limit)

@mcp.tool()
def export_chat_to_markdown(chat_jid: str, limit: int = 500) -> Dict[str, Any]:
    """Export a chat's latest messages from the LOCAL store to a Markdown transcript under ~/workspace/whatsapp-mcp/exports/; returns path and row count."""
    return _extra.export_chat_to_markdown(chat_jid, limit=limit)

@mcp.tool()
def get_voice_note_inventory(chat_jid: Optional[str] = None, days_back: int = 30, limit: int = 100) -> Dict[str, Any]:
    """List/count voice and audio notes (chat, sender, timestamp, size) from the LOCAL store."""
    return _extra.get_voice_note_inventory(chat_jid=chat_jid, days_back=days_back, limit=limit)

@mcp.tool()
def get_document_inventory(days_back: int = 30, limit: int = 100) -> Dict[str, Any]:
    """List documents (filename, chat, sender, timestamp, size) from the LOCAL store."""
    return _extra.get_document_inventory(days_back=days_back, limit=limit)

@mcp.tool()
def get_media_storage_report() -> Dict[str, Any]:
    """Total media size and file count by type across the whole LOCAL store."""
    return _extra.get_media_storage_report()

@mcp.tool()
def get_duplicate_media_files(limit: int = 50) -> Dict[str, Any]:
    """Media files stored more than once in the LOCAL store, grouped by file hash (or URL when no hash)."""
    return _extra.get_duplicate_media_files(limit=limit)

@mcp.tool()
def get_group_admin_directory(group_jid: str) -> Dict[str, Any]:
    """Structured directory of a group's owner, super-admins and admins (live read via the bridge's group info; read-only)."""
    return _extra.get_group_admin_directory(group_jid)

@mcp.tool()
def find_unanswered_group_questions(group_jid: str, hours_back: int = 48) -> Dict[str, Any]:
    """HEURISTIC over the LOCAL store: group messages containing '?' with no later message from a different sender in the stored history. A later message only proves the topic moved on, not that the question was answered."""
    return _extra.find_unanswered_group_questions(group_jid, hours_back=hours_back)


if __name__ == "__main__":
    # Initialize and run the server
    mcp.run(transport='stdio')