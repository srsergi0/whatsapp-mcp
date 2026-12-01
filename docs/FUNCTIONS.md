# Tool reference — 120 tools


## Session & account

| Tool | Description |
|---|---|
| `get_session_status` | Live bridge session status: connected, logged in, own number. |
| `set_push_name` | Change my own WhatsApp profile name. |
| `set_profile_status_text` | Set my profile 'about' status text. |
| `get_profile_picture` | Profile picture URL/info for a JID/number. |
| `set_profile_photo` | Set or remove MY OWN WhatsApp profile photo. |
| `get_user_info` | User info for a JID/number: status text, picture id, verified name, devices, LID. |
| `get_user_devices` | Linked devices known for a contact. |
| `is_on_whatsapp` | Check whether phone numbers (with country code) are on WhatsApp. |
| `get_privacy_settings` | My privacy settings (last seen, profile photo, groups, read receipts, online...). |
| `set_privacy_setting` | Set one privacy setting. name e.g. last_seen|profile|status|group_add|read_receipts; value e.g. all|contacts|none. |
| `get_status_privacy` | Who can see my Status (type + list). |
| `get_blocklist` | My blocklist. |
| `update_blocklist` | Block or unblock a contact. action: block|unblock. |

## Chats & messages

| Tool | Description |
|---|---|
| `list_chats` | Get WhatsApp chats matching specified criteria. |
| `get_chat` | Get WhatsApp chat metadata by JID. |
| `list_messages` | Get WhatsApp messages matching specified criteria with optional context. |
| `get_message_context` | Get context around a specific WhatsApp message. |
| `send_message` | Send a WhatsApp message to a person or group. For group chats use the JID. |
| `send_message_ex` | Send a text message and return its WhatsApp message ID (needed for edit/revoke/react tests). |
| `send_file` | Send a file such as a picture, raw audio, video or document via WhatsApp to the specified recipient. For group messages use the JID. |
| `send_audio_message` | Send any audio file as a WhatsApp audio message to the specified recipient. For group messages use the JID. If it errors due to ffmpeg not being installed, use send_file instead. |
| `reply_with_quote` | Reply quoting a specific message. |
| `forward_message` | Forward a text message stored locally to another chat (text only; media is not in the local store as protobuf). |
| `send_reaction` | React with an emoji to a message. sender = JID of the original message author (needed in groups). |
| `edit_message` | Edit a message I sent (WhatsApp edit window applies). |
| `revoke_message` | Delete a message for everyone (revoke). |
| `send_location` | Send a location pin to a chat. |
| `send_contact` | Send a contact card (vCard 3.0 text) to a chat. |
| `send_sticker` | Send a sticker (.webp file) to a chat. |
| `send_view_once` | Send view-once media (image .jpg/.png or video .mp4). |
| `pin_message` | Pin or unpin a message inside a chat. |
| `get_message_receipts` | Who saw/read my messages (delivered/read/played receipts), in groups and direct chats. |
| `mark_messages_read` | Mark messages as read. sender = JID of the messages' author (groups). |
| `mark_as_unread` | Mark a chat as unread (app state; syncs to the phone list). |
| `get_unread_chats` | LIMITED: local store has no read flag; approximated by unanswered chats, with the limitation stated in the result. |
| `get_unanswered_chats` | Chats whose last message is not from me (waiting for my reply). |
| `list_pendings` | Direct chats waiting for a reply (clients without an answer), oldest first. |
| `chat_stats` | Message statistics: totals, per sender, top hours, top words, media counts. Omit chat_jid for global stats. |
| `export_chat` | Export a full chat to a .txt file; returns the file path and message count. |
| `search_media` | List media messages (image/video/audio/document) with dates, optionally filtered by chat and type. |
| `download_media` | Download media from a WhatsApp message and get the local file path. |
| `view_media` | Download a media message and return its local path/kind/size so the file can be opened and viewed. |
| `transcribe_audio` | Transcribe an audio message. LIMITED on this VM: no local STT engine installed; returns the limitation honestly when unavailable. |
| `get_recent_events` | Recent bridge events: incoming calls, delivery/read receipts, message revocations, poll votes, presence. |
| `get_writing_style` | Stats about my own writing style from my sent messages. |
| `get_last_interaction` | Get most recent WhatsApp message involving the contact. |
| `schedule_message` | Store a message to be sent at send_at (ISO time) in the local schedule file. NOTE: this tool only records it; dispatch needs a runner calling send_message at that time. |
| `list_scheduled_messages` | List locally scheduled messages. |

## Chat organisation (app state)

| Tool | Description |
|---|---|
| `pin_chat` | Pin or unpin a chat in the chat list (app state). |
| `archive_chat` | Archive or unarchive a chat (app state). |
| `mute_chat` | Mute/unmute a chat or group. duration_hours=0 means forever. |
| `star_message` | Star or unstar a message. |
| `delete_chat` | Delete a whole chat from my list (app state). DESTRUCTIVE: only with the user's explicit order. |
| `create_label` | Create or edit a WhatsApp Business label. |
| `delete_label` | Delete a label. |
| `label_chat` | Apply or remove a label on a chat. |
| `label_message` | Apply or remove a label on a message. |

## Presence

| Tool | Description |
|---|---|
| `send_presence` | Set my presence: available|unavailable. |
| `send_chat_presence` | Show typing/recording presence in a chat. state: composing|paused, media: text|audio. |
| `subscribe_presence` | Subscribe to a contact's presence updates (logged as bridge events). |

## Polls & events

| Tool | Description |
|---|---|
| `send_poll` | Create a poll in a chat/group; returns the poll message ID. |
| `get_poll_results` | Tally votes for a poll created by this bridge (votes are captured from bridge events). |
| `vote_in_poll` | Vote in a poll, choosing option names exactly as written in the poll. |
| `send_event` | Create a WhatsApp event in a group (start_time = unix seconds). |

## Groups & communities

| Tool | Description |
|---|---|
| `get_joined_groups` | All groups this number is a member of. |
| `list_owned_groups` | Groups CREATED/OWNED by this number (owner == me), resolved locally via the whatsmeow LID map. |
| `create_group` | Create a group (or community with is_parent) with admin options set at creation. |
| `get_group_info` | Full group info including participants with phone numbers and admin flags. |
| `get_group_info_from_link` | Group info from an invite link (chat.whatsapp.com/...). |
| `update_group_participants` | Add/remove/promote/demote group participants. action: add|remove|promote|demote. |
| `get_group_requests` | Pending join requests for a group. |
| `update_group_requests` | Approve/reject group join requests. action: approve|reject. |
| `get_group_invite_link` | Get (or reset) a group's invite link. |
| `join_group_with_link` | Join a group from an invite link. |
| `join_group_with_invite` | Accept a direct group invite (not a public link). |
| `leave_group` | Leave a group. |
| `set_group_name` | Rename a group (must be allowed for me in that group). |
| `set_group_description` | Set a group's description. |
| `set_group_photo` | Set a group's photo from a local image file (empty path removes it). |
| `remove_group_photo` | Remove a group's photo (admin action). |
| `set_group_announce` | Set announce mode (only admins can send) on/off. |
| `set_group_locked` | Lock/unlock group info editing to admins. |
| `set_group_join_approval` | Set whether joining the group needs admin approval. |
| `set_group_member_add_mode` | Who can add members: admin_add|all_member_add. |
| `get_sub_groups` | Sub-groups of a community. |
| `get_linked_groups_participants` | All participants across a community's linked groups. |
| `link_group` | Link a group into a community (admin action). |
| `unlink_group` | Remove a group from a community (admin action). |
| `set_disappearing_timer` | Set disappearing-messages timer for a chat (0 = off, 86400 = 24h, 604800 = 7d, 7776000 = 90d). |

## Channels (newsletters)

| Tool | Description |
|---|---|
| `get_subscribed_newsletters` | Newsletters/channels this number follows. |
| `get_newsletter_info` | Newsletter/channel info by JID or invite key. |
| `get_newsletter_invite_link` | Invite link (whatsapp.com/channel/...) of a channel. |
| `follow_newsletter` | Follow a newsletter/channel. |
| `unfollow_newsletter` | Unfollow a newsletter/channel. |
| `create_newsletter` | Create a newsletter/channel. PUBLIC action: use only with explicit user approval. |
| `update_newsletter` | Edit the name and/or description of MY channel. Only with the user's explicit order. |
| `get_newsletter_messages` | Read posts of a WhatsApp channel (text, views, forwards, reaction counts). |
| `get_newsletter_message_updates` | Latest view/reaction updates for a channel's posts. |
| `newsletter_mark_viewed` | Mark channel posts as viewed (server_ids from get_newsletter_messages). |
| `newsletter_send_reaction` | React with an emoji to a channel post. |
| `newsletter_toggle_mute` | Mute or unmute a channel. |
| `newsletter_subscribe_live_updates` | Subscribe to live view/reaction updates of a channel. |
| `send_newsletter_message` | Post a text message to MY OWN channel. PUBLIC: only with the user's explicit order. |
| `get_newsletter_subscribers` | Subscribers of my channel (owner view). |
| `get_recommended_newsletters` | Channels recommended by WhatsApp for the given country codes (e.g. ["MZ"]). |

## Contacts & business

| Tool | Description |
|---|---|
| `search_contacts` | Search WhatsApp contacts by name or phone number. |
| `get_contact` | Local contact details (jid, number, name, message count) for a name/number/JID. |
| `get_contact_chats` | Get all WhatsApp chats involving the contact. |
| `get_direct_chat_by_contact` | Get WhatsApp chat metadata by sender phone number. |
| `get_contact_qr_link` | My own contact QR link (optionally revoke/regenerate it). |
| `resolve_contact_qr` | Resolve a contact QR code/link to a JID. |
| `get_business_profile` | Business profile (address, email, categories) for a JID/number, if any. |
| `get_order_details` | Details of a WhatsApp Business order message. |
| `resolve_business_message_link` | Resolve a business message link code (from a wa.me/message/... link). |

## Status

| Tool | Description |
|---|---|
| `post_status` | Post a text Status. PUBLIC action: use only with explicit user approval. |
| `post_status_media` | Post a photo/video status. PUBLIC: only with the user's explicit order. |

## Calls & misc

| Tool | Description |
|---|---|
| `reject_call` | Reject an incoming WhatsApp call (call_id from recent events). |
| `get_bot_list` | List Meta AI bots available to this account, with profiles. |
| `fetch_sticker_pack` | Fetch info about a sticker pack by its ID. |
| `set_default_disappearing_timer` | Set the default disappearing-messages timer for new chats. |

Uncategorised: []

## Phase A additions (v1.1, +21 local read-only tools)

search_all_conversations, get_business_followup_queue, generate_daily_business_digest, detect_customer_purchase_intent, get_sender_message_statistics, get_message_type_distribution, get_keyword_frequency_report, get_activity_hour_heatmap, get_link_domain_statistics, get_longest_conversations, get_silent_chats_report, get_group_participation_ranking, export_chat_to_csv, export_chat_to_json, export_chat_to_markdown, get_voice_note_inventory, get_document_inventory, get_media_storage_report, get_duplicate_media_files, get_group_admin_directory, find_unanswered_group_questions

All read the local message store (messages.db); coverage depends on bridge sync. Proposed via ChatGPT design session (147 proposals), implemented and live-tested 2026-12-01.
