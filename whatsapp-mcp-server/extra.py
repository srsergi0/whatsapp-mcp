"""Extra tools for the local WhatsApp MCP (expansion 2026-11-30).

A/B-level tools read the local SQLite store; C-level tools call the Go
bridge's generic /api/action endpoint. Honest limitations are returned as
data, never invented.
"""
import os
import re
import json
import sqlite3
import shutil
import importlib.util
from collections import Counter
from datetime import datetime
from typing import Any, Dict, List, Optional

import requests

from whatsapp import MESSAGES_DB_PATH, WHATSAPP_API_BASE_URL, download_media as _dl

STORE_DIR = os.path.dirname(MESSAGES_DB_PATH)
EXPORT_DIR = os.path.expanduser("~/workspace/whatsapp-mcp/exports")
SCHEDULED_PATH = os.path.join(STORE_DIR, "scheduled.json")


def _conn():
    return sqlite3.connect(MESSAGES_DB_PATH)


def api_action(action: str, **params) -> Dict[str, Any]:
    """Call the Go bridge /api/action endpoint."""
    try:
        resp = requests.post(
            f"{WHATSAPP_API_BASE_URL}/action",
            json={"action": action, "params": params},
            timeout=100,
        )
        try:
            data = resp.json()
        except Exception:
            return {"success": False, "message": f"HTTP {resp.status_code}: {resp.text[:300]}"}
        return data
    except requests.RequestException as e:
        return {"success": False, "message": f"Request error: {e}"}


# ---------------- A/B: local reading ----------------

def _last_messages_per_chat(conn):
    cur = conn.cursor()
    cur.execute(
        """
        SELECT c.jid, c.name, c.last_message_time, m.content, m.sender, m.is_from_me, m.id
        FROM chats c
        JOIN messages m ON m.chat_jid = c.jid AND m.timestamp = c.last_message_time
        ORDER BY c.last_message_time DESC
        """
    )
    return cur.fetchall()


def get_unanswered_chats(limit: int = 50) -> List[Dict[str, Any]]:
    """Chats whose last message is not from me (waiting for a reply)."""
    conn = _conn()
    try:
        rows = _last_messages_per_chat(conn)
        out = []
        for jid, name, t, content, sender, is_from_me, mid in rows:
            if not is_from_me:
                out.append({
                    "jid": jid, "name": name, "last_message_time": t,
                    "last_message": content, "last_sender": sender, "last_message_id": mid,
                })
            if len(out) >= limit:
                break
        return out
    finally:
        conn.close()


def get_unread_chats(limit: int = 50) -> Dict[str, Any]:
    """LIMITED: the local store does not keep per-chat read state, so this
    returns the same evidence available locally (chats whose last message is
    from the other side) and says so explicitly."""
    chats = get_unanswered_chats(limit=limit)
    return {
        "limited": True,
        "note": "Local messages.db has no read/unread flag; approximated by chats whose last message is not from me.",
        "chats": chats,
    }


def list_pendings(min_age_hours: float = 0, limit: int = 50) -> List[Dict[str, Any]]:
    """Direct (non-group) chats waiting for a reply, oldest first."""
    chats = get_unanswered_chats(limit=500)
    out = []
    now = datetime.now()
    for c in chats:
        if c["jid"].endswith("@g.us"):
            continue
        age_h = None
        try:
            t = datetime.fromisoformat(str(c["last_message_time"]).replace("Z", "+00:00"))
            age_h = (now - t.replace(tzinfo=None)).total_seconds() / 3600.0
        except Exception:
            pass
        if age_h is not None and age_h < min_age_hours:
            continue
        c = dict(c)
        c["age_hours"] = round(age_h, 1) if age_h is not None else None
        out.append(c)
    out.sort(key=lambda x: (x["age_hours"] is None, -(x["age_hours"] or 0)))
    return out[:limit]


def get_contact(query: str) -> Dict[str, Any]:
    """Full local contact info for a name/number/JID."""
    conn = _conn()
    try:
        cur = conn.cursor()
        cur.execute(
            """SELECT jid, name, last_message_time FROM chats
               WHERE (LOWER(name) LIKE LOWER(?) OR jid LIKE ?) AND jid NOT LIKE '%@g.us'
               ORDER BY last_message_time DESC LIMIT 10""",
            (f"%{query}%", f"%{query}%"),
        )
        rows = cur.fetchall()
        if not rows:
            return {"found": False, "query": query}
        jid, name, last_t = rows[0]
        cur.execute("SELECT COUNT(*) FROM messages WHERE chat_jid = ?", (jid,))
        count = cur.fetchone()[0]
        return {
            "found": True, "jid": jid, "phone_number": jid.split("@")[0],
            "name": name, "last_message_time": last_t, "message_count": count,
            "alternatives": [{"jid": r[0], "name": r[1]} for r in rows[1:]],
        }
    finally:
        conn.close()


def export_chat(chat_jid: str) -> Dict[str, Any]:
    """Export a full chat to a .txt file under ~/workspace/whatsapp-mcp/exports/."""
    conn = _conn()
    try:
        cur = conn.cursor()
        cur.execute("SELECT name FROM chats WHERE jid = ?", (chat_jid,))
        row = cur.fetchone()
        name = row[0] if row else chat_jid
        cur.execute(
            "SELECT timestamp, sender, content, is_from_me, media_type, filename FROM messages WHERE chat_jid = ? ORDER BY timestamp ASC",
            (chat_jid,),
        )
        msgs = cur.fetchall()
    finally:
        conn.close()
    os.makedirs(EXPORT_DIR, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", chat_jid)
    path = os.path.join(EXPORT_DIR, f"chat-{safe}.txt")
    with open(path, "w", encoding="utf-8") as f:
        f.write(f"Chat: {name} ({chat_jid})\nExported: {datetime.now().isoformat()}\nMessages: {len(msgs)}\n\n")
        for ts, sender, content, is_from_me, media_type, filename in msgs:
            who = "Me" if is_from_me else sender
            media = f"[{media_type}: {filename}] " if media_type else ""
            f.write(f"[{ts}] {who}: {media}{content or ''}\n")
    return {"success": True, "path": path, "chat_name": name, "messages": len(msgs)}


def chat_stats(chat_jid: Optional[str] = None) -> Dict[str, Any]:
    conn = _conn()
    try:
        cur = conn.cursor()
        where = "WHERE chat_jid = ?" if chat_jid else ""
        params = (chat_jid,) if chat_jid else ()
        cur.execute(f"SELECT COUNT(*) FROM messages {where}", params)
        total = cur.fetchone()[0]
        cur.execute(f"SELECT sender, is_from_me, COUNT(*) FROM messages {where} GROUP BY sender, is_from_me ORDER BY COUNT(*) DESC LIMIT 20", params)
        per_sender = [{"sender": s, "is_from_me": bool(m), "count": c} for s, m, c in cur.fetchall()]
        cur.execute(f"SELECT substr(timestamp, 12, 2) AS h, COUNT(*) FROM messages {where} GROUP BY h ORDER BY COUNT(*) DESC LIMIT 5", params)
        top_hours = [{"hour": h, "count": c} for h, c in cur.fetchall()]
        cur.execute(f"SELECT content FROM messages {where} AND content != '' LIMIT 5000", params)
        words = Counter()
        for (content,) in cur.fetchall():
            for w in re.findall(r"[A-Za-zÀ-ÿ]{4,}", (content or "").lower()):
                words[w] += 1
        cur.execute(f"SELECT media_type, COUNT(*) FROM messages {where} AND media_type IS NOT NULL AND media_type != '' GROUP BY media_type", params)
        media = {t: c for t, c in cur.fetchall()}
        return {
            "chat_jid": chat_jid, "total_messages": total, "per_sender": per_sender,
            "top_hours": top_hours, "top_words": words.most_common(15), "media_counts": media,
        }
    finally:
        conn.close()


def search_media(chat_jid: Optional[str] = None, media_type: Optional[str] = None, limit: int = 50) -> List[Dict[str, Any]]:
    conn = _conn()
    try:
        cur = conn.cursor()
        clauses = ["media_type IS NOT NULL", "media_type != ''"]
        params: List[Any] = []
        if chat_jid:
            clauses.append("chat_jid = ?")
            params.append(chat_jid)
        if media_type:
            clauses.append("media_type = ?")
            params.append(media_type)
        cur.execute(
            f"""SELECT id, chat_jid, sender, timestamp, media_type, filename, file_length, content
                FROM messages WHERE {' AND '.join(clauses)} ORDER BY timestamp DESC LIMIT ?""",
            (*params, limit),
        )
        return [
            {"message_id": r[0], "chat_jid": r[1], "sender": r[2], "timestamp": r[3],
             "media_type": r[4], "filename": r[5], "file_length": r[6], "caption": r[7]}
            for r in cur.fetchall()
        ]
    finally:
        conn.close()


def get_writing_style(chat_jid: Optional[str] = None, sample: int = 500) -> Dict[str, Any]:
    conn = _conn()
    try:
        cur = conn.cursor()
        where = "WHERE is_from_me = 1 AND content != ''"
        params: List[Any] = []
        if chat_jid:
            where += " AND chat_jid = ?"
            params.append(chat_jid)
        cur.execute(f"SELECT content FROM messages {where} ORDER BY timestamp DESC LIMIT ?", (*params, sample))
        texts = [r[0] for r in cur.fetchall() if r[0]]
    finally:
        conn.close()
    if not texts:
        return {"sample_messages": 0, "note": "no own text messages found"}
    total_chars = sum(len(t) for t in texts)
    words = Counter()
    emojis = Counter()
    for t in texts:
        for w in re.findall(r"[A-Za-zÀ-ÿ]{3,}", t.lower()):
            words[w] += 1
        for ch in t:
            if ord(ch) > 0x2500:
                emojis[ch] += 1
    return {
        "sample_messages": len(texts),
        "avg_chars": round(total_chars / len(texts), 1),
        "avg_words": round(sum(len(t.split()) for t in texts) / len(texts), 1),
        "messages_starting_lowercase_pct": round(100 * sum(1 for t in texts if t[:1].islower()) / len(texts), 1),
        "messages_without_final_period_pct": round(100 * sum(1 for t in texts if not t.rstrip().endswith((".", "!", "?"))) / len(texts), 1),
        "top_words": words.most_common(15),
        "top_emojis": emojis.most_common(10),
    }


def view_media(message_id: str, chat_jid: str) -> Dict[str, Any]:
    """Download media (if needed) and describe the local file so it can be opened/read."""
    path = _dl(message_id, chat_jid)
    if not path:
        return {"success": False, "message": "download failed"}
    try:
        size = os.path.getsize(path)
    except OSError as e:
        return {"success": False, "message": str(e)}
    ext = os.path.splitext(path)[1].lower()
    kind = {".jpg": "image", ".jpeg": "image", ".png": "image", ".webp": "image",
            ".mp4": "video", ".ogg": "audio", ".mp3": "audio", ".pdf": "document"}.get(ext, "file")
    return {"success": True, "path": path, "size_bytes": size, "kind": kind,
            "note": "Open/read the file at this path to view its content."}


def transcribe_audio(message_id: str, chat_jid: str) -> Dict[str, Any]:
    """Transcribe a voice/audio message. Uses a local STT engine only if one
    is actually installed; otherwise returns the honest limitation."""
    engine = None
    if shutil.which("whisper"):
        engine = "whisper-cli"
    elif importlib.util.find_spec("faster_whisper"):
        engine = "faster_whisper"
    elif importlib.util.find_spec("whisper"):
        engine = "openai-whisper"
    elif importlib.util.find_spec("vosk"):
        engine = "vosk"
    if engine is None:
        return {
            "success": False, "limited": True, "engine": None,
            "message": "No local speech-to-text engine installed on this VM (checked: whisper CLI, openai-whisper, faster-whisper, vosk). ffmpeg exists but does not transcribe. Install one (e.g. faster-whisper) to enable this tool; the tool is wired and will use it automatically.",
        }
    path = _dl(message_id, chat_jid)
    if not path:
        return {"success": False, "message": "audio download failed"}
    try:
        if engine == "faster_whisper":
            from faster_whisper import WhisperModel
            model = WhisperModel("tiny")
            segments, _info = model.transcribe(path)
            text = " ".join(s.text for s in segments)
            return {"success": True, "engine": engine, "path": path, "text": text}
        if engine == "whisper-cli":
            import subprocess, tempfile
            outdir = tempfile.mkdtemp()
            subprocess.run(["whisper", path, "--model", "tiny", "--output_format", "txt", "--output_dir", outdir], check=True, capture_output=True)
            base = os.path.splitext(os.path.basename(path))[0] + ".txt"
            with open(os.path.join(outdir, base)) as f:
                return {"success": True, "engine": engine, "path": path, "text": f.read()}
        return {"success": False, "limited": True, "engine": engine, "message": f"engine {engine} detected but adapter not implemented"}
    except Exception as e:
        return {"success": False, "message": f"transcription failed: {e}"}


# ---------------- scheduling (local file, no new cron) ----------------

def _load_scheduled() -> List[Dict[str, Any]]:
    if os.path.exists(SCHEDULED_PATH):
        try:
            with open(SCHEDULED_PATH) as f:
                return json.load(f)
        except Exception:
            return []
    return []


def schedule_message(recipient: str, message: str, send_at: str, timezone: str = "Africa/Maputo") -> Dict[str, Any]:
    items = _load_scheduled()
    entry = {
        "id": f"sched-{len(items) + 1}-{int(datetime.now().timestamp())}",
        "recipient": recipient, "message": message, "send_at": send_at,
        "timezone": timezone, "status": "pending",
        "created_at": datetime.now().isoformat(),
        "note": "Stored locally in the bridge store. Dispatch requires a runner: the existing 10-min bridge guardian does NOT send scheduled messages; a dispatcher must call send_message at send_at. Nothing is sent by this tool itself.",
    }
    items.append(entry)
    with open(SCHEDULED_PATH, "w") as f:
        json.dump(items, f, indent=1)
    return {"success": True, "scheduled": entry}


def list_scheduled_messages() -> List[Dict[str, Any]]:
    return _load_scheduled()


def get_recent_events(limit: int = 50) -> Dict[str, Any]:
    """Read events logged by the bridge (calls, receipts, revokes, presence)."""
    return api_action("get_recent_events", limit=limit)


# ---------------- Receipts: who saw my messages ----------------

def get_message_receipts(message_id: str = "", chat_jid: str = "", limit: int = 50) -> Dict[str, Any]:
    """Who received/read/played MY messages, from bridge receipt events.

    Data source: store/events.jsonl (type=receipt) captured live by the Go
    bridge since the 2026-11-30 expansion. Older messages have no receipt
    data — that limitation is returned in the result, never hidden.
    In groups, sender is the participant LID, resolved to phone/name via
    get_group_info when possible.
    """
    path = os.path.join(STORE_DIR, "events.jsonl")
    if not os.path.exists(path):
        return {"success": False, "message": "no events file yet", "receipts": []}
    rows = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                e = json.loads(line)
            except Exception:
                continue
            if e.get("type") != "receipt":
                continue
            if chat_jid and e.get("chat_jid") != chat_jid:
                continue
            ids = e.get("message_ids") or []
            if message_id and message_id not in ids:
                continue
            rows.append(e)
    # group by (chat, message_id, sender)
    by_msg: Dict[str, Dict[str, Any]] = {}
    for e in rows:
        for mid in (e.get("message_ids") or []):
            key = f"{e.get('chat_jid')}|{mid}"
            m = by_msg.setdefault(key, {
                "chat_jid": e.get("chat_jid"), "message_id": mid,
                "readers": [], "delivered_to": [], "other_events": [],
            })
            entry = {"sender": e.get("sender"), "ts": e.get("ts")}
            rt = e.get("receipt_type") or ""
            if rt in ("read", "played", "read-self"):
                if entry not in m["readers"]:
                    m["readers"].append(entry)
            elif rt == "delivered":
                if entry not in m["delivered_to"]:
                    m["delivered_to"].append(entry)
            else:
                m["other_events"].append({**entry, "receipt_type": rt})
    out = sorted(by_msg.values(), key=lambda m: max(
        [r["ts"] for r in m["readers"] + m["delivered_to"] + m["other_events"]] or [""]), reverse=True)[:limit]
    # resolve group participant LIDs to phone/name
    group_cache: Dict[str, Dict[str, Any]] = {}
    for m in out:
        cj = m["chat_jid"] or ""
        if cj.endswith("@g.us"):
            if cj not in group_cache:
                info = api_action("get_group_info", chat_jid=cj)
                idata = info.get("data") or {}
                mp = {}
                for p in (idata.get("participants") or []):
                    lid = str(p.get("lid") or "")
                    if lid:
                        mp[lid] = {"phone_number": p.get("phone_number"), "display_name": p.get("display_name")}
                    pj = str(p.get("jid") or "")
                    if pj:
                        mp[pj] = {"phone_number": p.get("phone_number"), "display_name": p.get("display_name")}
                group_cache[cj] = mp
            mp = group_cache[cj]
            lidmap = _lid_map()
            for lst in ("readers", "delivered_to"):
                for r in m[lst]:
                    s = str(r.get("sender") or "")
                    base = s.split(":")[0].split("@")[0]
                    if lidmap.get(base):
                        r["phone_number"] = lidmap[base]
                    hit = mp.get(s) or mp.get(base) or mp.get(base + "@lid")
                    if hit:
                        r["phone_number"] = hit.get("phone_number") or r.get("phone_number")
                        r["display_name"] = hit.get("display_name")
    lidmap = _lid_map()
    for m in out:
        if not (m["chat_jid"] or "").endswith("@g.us"):
            for lst in ("readers", "delivered_to"):
                for r in m[lst]:
                    base = str(r.get("sender") or "").split(":")[0].split("@")[0]
                    if lidmap.get(base):
                        r["phone_number"] = lidmap[base]
    return {
        "success": True,
        "note": "Receipts exist only for messages while the bridge was online with event capture (since 2026-11-30 expansion). No entry = no receipt captured, not proof the person did not read it in the app before that.",
        "count": len(out),
        "messages": out,
    }


# ---------------- Owned groups (created by me) ----------------

def _lid_map() -> Dict[str, str]:
    """Local LID -> phone-number map from the whatsmeow store (no network)."""
    path = os.path.join(STORE_DIR, "whatsapp.db")
    out: Dict[str, str] = {}
    if not os.path.exists(path):
        return out
    try:
        con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        for lid, pn in con.execute("SELECT lid, pn FROM whatsmeow_lid_map"):
            out[str(lid)] = str(pn)
        con.close()
    except Exception:
        pass
    return out


def resolve_lid(lid: str) -> str:
    """Resolve a LID (or LID JID) to a phone number using the local map."""
    base = str(lid or "").split("@")[0].split(":")[0]
    return _lid_map().get(base, "")


def list_owned_groups() -> Dict[str, Any]:
    """Groups CREATED/OWNED by this number. Owner LIDs are resolved with
    the local whatsmeow lid_map (instant, no network queries), so the
    result is complete and stable — groups whose owner LID is not in the
    local map are reported as unresolved, never silently dropped."""
    status = api_action("get_session_status")
    data = status.get("data") or {}
    own_number = str(data.get("own_number") or "")
    own_jid = str(data.get("own_jid") or "")
    joined = api_action("get_joined_groups")
    groups = joined.get("data") or []
    lidmap = _lid_map()
    mine, unresolved = [], []
    for g in groups:
        owner_pn = str(g.get("owner_pn") or "")
        owner_jid = str(g.get("owner_jid") or "")
        if not owner_pn and owner_jid.endswith("@lid"):
            lid_user = owner_jid.split("@")[0].split(":")[0]
            pn = lidmap.get(lid_user)
            if pn:
                owner_pn = pn + "@s.whatsapp.net"
            else:
                unresolved.append(g.get("jid"))
                continue
        owner_pn_user = owner_pn.split("@")[0].split(":")[0]
        if (own_number and owner_pn_user == own_number) or (own_jid and owner_jid == own_jid):
            mine.append({
                "jid": g.get("jid"), "name": g.get("name"),
                "participant_count": g.get("participant_count"),
                "created": g.get("created"),
                "owner_pn": owner_pn, "owner_jid": owner_jid,
            })
    for g in mine:
        if not g.get("participant_count"):
            try:
                info = api_action("get_group_info", chat_jid=g.get("jid"))
                idata = info.get("data") or {}
                g["participant_count"] = idata.get("participant_count")
                if not g.get("name"):
                    g["name"] = idata.get("name")
            except Exception:
                pass
    return {"success": True, "own_number": own_number,
            "total_joined_groups": len(groups), "owned_count": len(mine),
            "unresolved_owner_groups": unresolved,
            "owned_groups": mine}


def get_newsletter_invite_link(jid: str) -> Dict[str, Any]:
    """Invite link (whatsapp.com/channel/<code>) of a channel, from its metadata."""
    info = api_action("get_newsletter_info", jid=jid)
    data = info.get("data") or {}
    tm = data.get("thread_metadata") or {}
    invite = tm.get("invite")
    if isinstance(invite, dict):
        invite = invite.get("text") or invite.get("code") or ""
    name = tm.get("name")
    if isinstance(name, dict):
        name = name.get("text")
    if invite:
        return {"success": True, "jid": jid, "name": name,
                "invite_code": invite, "link": f"https://whatsapp.com/channel/{invite}"}
    return {"success": False, "jid": jid, "name": name, "message": "no invite code in channel metadata"}


# ---------------- Phase A (2026-12-01): local-store analytics, read-only ----------------
# All tools in this section read ONLY the local SQLite store (messages.db),
# except get_group_admin_directory, which uses the existing read-only bridge
# action get_group_info. Coverage depends on how much history the bridge has
# synced into the local store; results say so, they are never padded.

import csv as _csv
from datetime import timedelta

LOCAL_NOTE = "Local store only (messages.db); coverage depends on bridge sync history."


def _cutoff(days: float) -> str:
    return (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")


def _parse_ts(t) -> Optional[datetime]:
    try:
        d = datetime.fromisoformat(str(t).replace("Z", "+00:00"))
        return d.replace(tzinfo=None)
    except Exception:
        return None


def _chat_names(conn) -> Dict[str, str]:
    return {j: (n or "") for j, n in conn.execute("SELECT jid, name FROM chats")}


def _snippet(text: str, query: str = "", width: int = 160) -> str:
    t = (text or "").replace("\n", " ")
    if query:
        i = t.lower().find(query.lower())
        if i > 40:
            t = "..." + t[max(0, i - 40):]
    return t[:width]


def search_all_conversations(query: str, chat_jid: Optional[str] = None, sender: Optional[str] = None,
                             date_from: Optional[str] = None, date_to: Optional[str] = None,
                             limit: int = 30) -> List[Dict[str, Any]]:
    """Full-text (substring) search across all chats in the LOCAL store."""
    conn = _conn()
    try:
        clauses = ["instr(LOWER(content), LOWER(?)) > 0"]
        params: List[Any] = [query]
        if chat_jid:
            clauses.append("chat_jid = ?")
            params.append(chat_jid)
        if sender:
            clauses.append("sender = ?")
            params.append(sender)
        if date_from:
            clauses.append("timestamp >= ?")
            params.append(date_from)
        if date_to:
            clauses.append("timestamp <= ?")
            params.append(date_to)
        cur = conn.execute(
            f"""SELECT id, chat_jid, sender, is_from_me, timestamp, content FROM messages
                WHERE {' AND '.join(clauses)} ORDER BY timestamp DESC LIMIT ?""",
            (*params, limit),
        )
        names = _chat_names(conn)
        return [{
            "message_id": r[0], "chat_jid": r[1], "chat_name": names.get(r[1], ""),
            "sender": r[2], "is_from_me": bool(r[3]), "timestamp": r[4],
            "snippet": _snippet(r[5] or "", query),
        } for r in cur.fetchall()]
    finally:
        conn.close()


def get_business_followup_queue(days_back: int = 7, inactivity_hours: float = 24,
                                limit: int = 30) -> Dict[str, Any]:
    """DM chats (no groups/channels/status) whose last message is from the
    other side, within days_back, and waiting at least inactivity_hours.
    Reads the LOCAL store only."""
    conn = _conn()
    try:
        rows = _last_messages_per_chat(conn)
    finally:
        conn.close()
    now = datetime.now()
    out = []
    for jid, name, t, content, sender, is_from_me, mid in rows:
        if is_from_me or jid.endswith("@g.us") or jid.endswith("@newsletter") or jid == "status@broadcast":
            continue
        d = _parse_ts(t)
        if d is None:
            continue
        age_h = (now - d).total_seconds() / 3600.0
        if age_h < inactivity_hours or age_h > days_back * 24:
            continue
        out.append({
            "chat_jid": jid, "contact_name": name, "last_message": content,
            "last_message_at": t, "last_sender": sender,
            "hours_waiting": round(age_h, 1),
        })
    out.sort(key=lambda x: -x["hours_waiting"])
    return {"source": LOCAL_NOTE, "count": len(out[:limit]), "followups": out[:limit]}


def generate_daily_business_digest(date: Optional[str] = None) -> Dict[str, Any]:
    """Counts for one day from the LOCAL store: received, sent, active chats,
    unanswered DMs (last message that day not from me) and busiest chats."""
    day = date or datetime.now().strftime("%Y-%m-%d")
    conn = _conn()
    try:
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM messages WHERE substr(timestamp,1,10) = ? AND is_from_me = 0", (day,))
        received = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM messages WHERE substr(timestamp,1,10) = ? AND is_from_me = 1", (day,))
        sent = cur.fetchone()[0]
        cur.execute("SELECT COUNT(DISTINCT chat_jid) FROM messages WHERE substr(timestamp,1,10) = ?", (day,))
        active = cur.fetchone()[0]
        cur.execute(
            """SELECT chat_jid, COUNT(*) AS n FROM messages WHERE substr(timestamp,1,10) = ?
               GROUP BY chat_jid ORDER BY n DESC LIMIT 5""", (day,))
        names = _chat_names(conn)
        busiest = [{"chat_jid": j, "chat_name": names.get(j, ""), "messages": n} for j, n in cur.fetchall()]
        rows = _last_messages_per_chat(conn)
    finally:
        conn.close()
    unanswered = [
        {"chat_jid": jid, "contact_name": name, "last_message": content, "last_message_at": t}
        for jid, name, t, content, sender, is_from_me, mid in rows
        if not is_from_me and not jid.endswith("@g.us") and not jid.endswith("@newsletter")
        and jid != "status@broadcast" and str(t)[:10] == day
    ]
    return {
        "source": LOCAL_NOTE, "date": day,
        "messages_received": received, "messages_sent": sent,
        "active_chats": active, "unanswered_dms": len(unanswered),
        "unanswered_list": unanswered[:20], "busiest_chats": busiest,
    }


PURCHASE_KEYWORDS = [
    "preço", "quanto custa", "quero comprar", "comprar", "encomenda",
    "pagamento", "pagar", "m-pesa", "mpesa", "e-mola", "emola",
    "price", "how much", "buy", "order", "valor",
]


def detect_customer_purchase_intent(days_back: int = 7, limit: int = 30) -> Dict[str, Any]:
    """Keyword-rule detection (NO AI): incoming messages in the LOCAL store
    containing PT/EN buying keywords. A match is a keyword hit, not proof of
    a real purchase intention."""
    conn = _conn()
    try:
        cur = conn.execute(
            """SELECT id, chat_jid, sender, timestamp, content FROM messages
               WHERE is_from_me = 0 AND content != '' AND timestamp >= ?
               ORDER BY timestamp DESC LIMIT 5000""",
            (_cutoff(days_back),),
        )
        rows = cur.fetchall()
        names = _chat_names(conn)
    finally:
        conn.close()
    out = []
    for mid, jid, sender, ts, content in rows:
        low = (content or "").lower()
        hits = [k for k in PURCHASE_KEYWORDS if k in low]
        if not hits:
            continue
        out.append({
            "message_id": mid, "chat_jid": jid, "chat_name": names.get(jid, ""),
            "sender": sender, "timestamp": ts, "keywords": hits,
            "snippet": _snippet(content or ""),
        })
        if len(out) >= limit:
            break
    return {"source": LOCAL_NOTE, "method": "keyword rules only",
            "keywords_used": PURCHASE_KEYWORDS, "count": len(out), "matches": out}


def get_sender_message_statistics(chat_jid: str, days_back: int = 30) -> Dict[str, Any]:
    """Message counts per sender in one chat, from the LOCAL store."""
    conn = _conn()
    try:
        cur = conn.execute(
            """SELECT sender, is_from_me, COUNT(*), MIN(timestamp), MAX(timestamp)
               FROM messages WHERE chat_jid = ? AND timestamp >= ?
               GROUP BY sender, is_from_me ORDER BY COUNT(*) DESC""",
            (chat_jid, _cutoff(days_back)),
        )
        rows = cur.fetchall()
        names = _chat_names(conn)
    finally:
        conn.close()
    senders = [{
        "sender": s, "is_from_me": bool(m), "messages": c, "first_at": f, "last_at": l,
    } for s, m, c, f, l in rows]
    return {"source": LOCAL_NOTE, "chat_jid": chat_jid, "chat_name": names.get(chat_jid, ""),
            "days_back": days_back, "total": sum(s["messages"] for s in senders),
            "senders": senders}


def get_message_type_distribution(chat_jid: Optional[str] = None, days_back: int = 30) -> Dict[str, Any]:
    """Counts by message type (text/image/video/audio/document/sticker...)
    in the LOCAL store. Rows without media_type count as text."""
    conn = _conn()
    try:
        clauses = ["timestamp >= ?"]
        params: List[Any] = [_cutoff(days_back)]
        if chat_jid:
            clauses.append("chat_jid = ?")
            params.append(chat_jid)
        cur = conn.execute(
            f"""SELECT CASE WHEN media_type IS NULL OR media_type = '' THEN 'text' ELSE media_type END AS t,
                       COUNT(*) FROM messages WHERE {' AND '.join(clauses)} GROUP BY t ORDER BY COUNT(*) DESC""",
            tuple(params),
        )
        rows = cur.fetchall()
    finally:
        conn.close()
    by_type = {t: c for t, c in rows}
    return {"source": LOCAL_NOTE, "chat_jid": chat_jid, "days_back": days_back,
            "total": sum(by_type.values()), "by_type": by_type}


def get_keyword_frequency_report(keywords: List[str], days_back: int = 30) -> Dict[str, Any]:
    """How many messages in the LOCAL store mention each keyword."""
    conn = _conn()
    try:
        out = []
        for kw in keywords:
            cur = conn.execute(
                """SELECT COUNT(*) FROM messages WHERE instr(LOWER(content), LOWER(?)) > 0
                   AND timestamp >= ?""",
                (kw, _cutoff(days_back)),
            )
            out.append({"keyword": kw, "messages": cur.fetchone()[0]})
    finally:
        conn.close()
    out.sort(key=lambda x: -x["messages"])
    return {"source": LOCAL_NOTE, "days_back": days_back, "keywords": out}


def get_activity_hour_heatmap(chat_jid: Optional[str] = None, days_back: int = 30) -> Dict[str, Any]:
    """Message counts by hour of day (0-23) and by weekday, LOCAL store.
    Hours are the timestamps as stored (bridge local time)."""
    conn = _conn()
    try:
        clauses = ["timestamp >= ?"]
        params: List[Any] = [_cutoff(days_back)]
        if chat_jid:
            clauses.append("chat_jid = ?")
            params.append(chat_jid)
        w = " AND ".join(clauses)
        cur = conn.execute(
            f"SELECT substr(timestamp,12,2) AS h, COUNT(*) FROM messages WHERE {w} GROUP BY h", tuple(params))
        by_hour = {str(int(h)): c for h, c in cur.fetchall() if h is not None}
        cur = conn.execute(
            f"SELECT strftime('%w', substr(timestamp,1,10)) AS wd, COUNT(*) FROM messages WHERE {w} GROUP BY wd",
            tuple(params))
        names_wd = {"0": "Sunday", "1": "Monday", "2": "Tuesday", "3": "Wednesday",
                    "4": "Thursday", "5": "Friday", "6": "Saturday"}
        by_weekday = {names_wd.get(str(wd), str(wd)): c for wd, c in cur.fetchall() if wd is not None}
    finally:
        conn.close()
    return {"source": LOCAL_NOTE, "chat_jid": chat_jid, "days_back": days_back,
            "by_hour": by_hour, "by_weekday": by_weekday}


_URL_RE = re.compile(r"https?://([A-Za-z0-9.-]+\.[A-Za-z]{2,})")


def get_link_domain_statistics(chat_jid: Optional[str] = None, days_back: int = 30) -> Dict[str, Any]:
    """Domains of URLs shared in messages (LOCAL store), top 20."""
    conn = _conn()
    try:
        clauses = ["content LIKE '%http%'", "timestamp >= ?"]
        params: List[Any] = [_cutoff(days_back)]
        if chat_jid:
            clauses.append("chat_jid = ?")
            params.append(chat_jid)
        cur = conn.execute(
            f"SELECT content FROM messages WHERE {' AND '.join(clauses)} LIMIT 20000", tuple(params))
        domains = Counter()
        total = 0
        for (content,) in cur.fetchall():
            for d in _URL_RE.findall(content or ""):
                domains[d.lower()] += 1
                total += 1
    finally:
        conn.close()
    return {"source": LOCAL_NOTE, "chat_jid": chat_jid, "days_back": days_back,
            "total_links": total,
            "domains": [{"domain": d, "count": c} for d, c in domains.most_common(20)]}


def get_longest_conversations(days_back: int = 30, limit: int = 20) -> List[Dict[str, Any]]:
    """Chats ranked by message count in the period (LOCAL store)."""
    conn = _conn()
    try:
        cur = conn.execute(
            """SELECT chat_jid, COUNT(*),
                      SUM(CASE WHEN is_from_me = 1 THEN 1 ELSE 0 END),
                      SUM(CASE WHEN is_from_me = 0 THEN 1 ELSE 0 END), MAX(timestamp)
               FROM messages WHERE timestamp >= ? GROUP BY chat_jid ORDER BY COUNT(*) DESC LIMIT ?""",
            (_cutoff(days_back), limit),
        )
        rows = cur.fetchall()
        names = _chat_names(conn)
    finally:
        conn.close()
    return [{
        "chat_jid": j, "chat_name": names.get(j, ""), "messages": n,
        "sent_by_me": s or 0, "received": r or 0, "last_message_at": mx,
    } for j, n, s, r, mx in rows]


def get_silent_chats_report(inactive_days: int = 14, limit: int = 30) -> Dict[str, Any]:
    """Chats whose last message is older than inactive_days (LOCAL store)."""
    conn = _conn()
    try:
        cur = conn.execute(
            "SELECT jid, name, last_message_time FROM chats WHERE last_message_time < ? ORDER BY last_message_time ASC LIMIT ?",
            (_cutoff(inactive_days), limit),
        )
        rows = cur.fetchall()
    finally:
        conn.close()
    now = datetime.now()
    out = []
    for jid, name, t in rows:
        d = _parse_ts(t)
        out.append({
            "chat_jid": jid, "chat_name": name, "last_message_time": t,
            "days_silent": round((now - d).total_seconds() / 86400.0, 1) if d else None,
        })
    return {"source": LOCAL_NOTE, "count": len(out), "chats": out}


def get_group_participation_ranking(group_jid: str, days_back: int = 30) -> Dict[str, Any]:
    """Senders ranked by message count in a group (LOCAL store)."""
    stats = get_sender_message_statistics(group_jid, days_back=days_back)
    total = stats["total"] or 0
    ranking = []
    for s in stats["senders"]:
        s = dict(s)
        s["share_pct"] = round(100.0 * s["messages"] / total, 1) if total else 0
        ranking.append(s)
    return {"source": LOCAL_NOTE, "group_jid": group_jid, "chat_name": stats["chat_name"],
            "days_back": days_back, "total_messages": total, "ranking": ranking}


def _export_rows(conn, chat_jid: str, limit: int):
    cur = conn.execute(
        """SELECT timestamp, sender, is_from_me, media_type, filename, content
           FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT ?""",
        (chat_jid, limit),
    )
    rows = cur.fetchall()
    rows.reverse()
    return rows


def _export_base(chat_jid: str, ext: str) -> str:
    os.makedirs(EXPORT_DIR, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", chat_jid)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return os.path.join(EXPORT_DIR, f"chat-{safe}-{stamp}.{ext}")


def export_chat_to_csv(chat_jid: str, limit: int = 500) -> Dict[str, Any]:
    """Export the latest `limit` messages of a chat (LOCAL store) to CSV."""
    conn = _conn()
    try:
        rows = _export_rows(conn, chat_jid, limit)
        names = _chat_names(conn)
    finally:
        conn.close()
    path = _export_base(chat_jid, "csv")
    with open(path, "w", encoding="utf-8", newline="") as f:
        w = _csv.writer(f)
        w.writerow(["timestamp", "sender", "is_from_me", "media_type", "filename", "content"])
        for r in rows:
            w.writerow([r[0], r[1], int(bool(r[2])), r[3] or "", r[4] or "", r[5] or ""])
    return {"success": True, "source": LOCAL_NOTE, "path": path,
            "chat_name": names.get(chat_jid, ""), "rows": len(rows)}


def export_chat_to_json(chat_jid: str, limit: int = 500) -> Dict[str, Any]:
    """Export the latest `limit` messages of a chat (LOCAL store) to JSON."""
    conn = _conn()
    try:
        rows = _export_rows(conn, chat_jid, limit)
        names = _chat_names(conn)
    finally:
        conn.close()
    msgs = [{
        "timestamp": r[0], "sender": r[1], "is_from_me": bool(r[2]),
        "media_type": r[3] or "", "filename": r[4] or "", "content": r[5] or "",
    } for r in rows]
    path = _export_base(chat_jid, "json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"chat_jid": chat_jid, "chat_name": names.get(chat_jid, ""),
                   "exported_at": datetime.now().isoformat(), "messages": msgs},
                  f, ensure_ascii=False, indent=1)
    return {"success": True, "source": LOCAL_NOTE, "path": path,
            "chat_name": names.get(chat_jid, ""), "rows": len(msgs)}


def export_chat_to_markdown(chat_jid: str, limit: int = 500) -> Dict[str, Any]:
    """Export the latest `limit` messages of a chat (LOCAL store) to a
    Markdown transcript."""
    conn = _conn()
    try:
        rows = _export_rows(conn, chat_jid, limit)
        names = _chat_names(conn)
    finally:
        conn.close()
    name = names.get(chat_jid, "")
    path = _export_base(chat_jid, "md")
    with open(path, "w", encoding="utf-8") as f:
        f.write(f"# {name} ({chat_jid})\n\nExported: {datetime.now().isoformat()} — {len(rows)} messages (local store)\n\n")
        for ts, sender, is_from_me, media_type, filename, content in rows:
            who = "Me" if is_from_me else sender
            media = f"[{media_type}: {filename}] " if media_type else ""
            f.write(f"- **[{ts}] {who}:** {media}{(content or '').replace(chr(10), ' ')}\n")
    return {"success": True, "source": LOCAL_NOTE, "path": path,
            "chat_name": name, "rows": len(rows)}


def get_voice_note_inventory(chat_jid: Optional[str] = None, days_back: int = 30,
                             limit: int = 100) -> Dict[str, Any]:
    """Voice/audio notes in the LOCAL store (media_type audio/voice/ptt)."""
    conn = _conn()
    try:
        clauses = ["media_type IN ('audio','voice','ptt')", "timestamp >= ?"]
        params: List[Any] = [_cutoff(days_back)]
        if chat_jid:
            clauses.append("chat_jid = ?")
            params.append(chat_jid)
        cur = conn.execute(
            f"""SELECT id, chat_jid, sender, timestamp, filename, file_length
                FROM messages WHERE {' AND '.join(clauses)} ORDER BY timestamp DESC LIMIT ?""",
            (*params, limit),
        )
        rows = cur.fetchall()
        names = _chat_names(conn)
    finally:
        conn.close()
    notes = [{
        "message_id": r[0], "chat_jid": r[1], "chat_name": names.get(r[1], ""),
        "sender": r[2], "timestamp": r[3], "filename": r[4], "file_length": r[5],
    } for r in rows]
    return {"source": LOCAL_NOTE, "count": len(notes),
            "total_bytes": sum(n["file_length"] or 0 for n in notes), "notes": notes}


def get_document_inventory(days_back: int = 30, limit: int = 100) -> Dict[str, Any]:
    """Documents in the LOCAL store: filename, chat, sender, date, size."""
    conn = _conn()
    try:
        cur = conn.execute(
            """SELECT id, chat_jid, sender, timestamp, filename, file_length
               FROM messages WHERE media_type = 'document' AND timestamp >= ?
               ORDER BY timestamp DESC LIMIT ?""",
            (_cutoff(days_back), limit),
        )
        rows = cur.fetchall()
        names = _chat_names(conn)
    finally:
        conn.close()
    docs = [{
        "message_id": r[0], "chat_jid": r[1], "chat_name": names.get(r[1], ""),
        "sender": r[2], "timestamp": r[3], "filename": r[4], "file_length": r[5],
    } for r in rows]
    return {"source": LOCAL_NOTE, "count": len(docs),
            "total_bytes": sum(d["file_length"] or 0 for d in docs), "documents": docs}


def get_media_storage_report() -> Dict[str, Any]:
    """Total stored media size by type across the whole LOCAL store."""
    conn = _conn()
    try:
        cur = conn.execute(
            """SELECT media_type, COUNT(*), COALESCE(SUM(file_length), 0)
               FROM messages WHERE media_type IS NOT NULL AND media_type != ''
               GROUP BY media_type ORDER BY SUM(file_length) DESC"""
        )
        rows = cur.fetchall()
    finally:
        conn.close()
    by_type = [{
        "media_type": t, "files": c, "total_bytes": b,
        "total_mb": round(b / 1048576.0, 2),
    } for t, c, b in rows]
    return {"source": LOCAL_NOTE, "by_type": by_type,
            "grand_total_bytes": sum(x["total_bytes"] for x in by_type),
            "grand_total_files": sum(x["files"] for x in by_type)}


def get_duplicate_media_files(limit: int = 50) -> Dict[str, Any]:
    """Media files stored more than once in the LOCAL store: grouped by
    file_sha256 (hex) when present, otherwise by URL."""
    conn = _conn()
    try:
        cur = conn.execute(
            """SELECT CASE WHEN file_sha256 IS NOT NULL THEN 'sha256' ELSE 'url' END AS key_type,
                      CASE WHEN file_sha256 IS NOT NULL THEN hex(file_sha256) ELSE url END AS k,
                      COUNT(*) AS n, COALESCE(SUM(file_length), 0)
               FROM messages
               WHERE media_type IS NOT NULL AND media_type != ''
                 AND (file_sha256 IS NOT NULL OR (url IS NOT NULL AND url != ''))
               GROUP BY key_type, k HAVING n > 1 ORDER BY n DESC LIMIT ?""",
            (limit,),
        )
        groups = cur.fetchall()
        out = []
        for key_type, k, n, total_bytes in groups:
            if key_type == "sha256":
                cur2 = conn.execute(
                    """SELECT id, chat_jid, filename, timestamp, file_length FROM messages
                       WHERE hex(file_sha256) = ? ORDER BY timestamp DESC LIMIT 10""", (k,))
            else:
                cur2 = conn.execute(
                    """SELECT id, chat_jid, filename, timestamp, file_length FROM messages
                       WHERE url = ? AND file_sha256 IS NULL ORDER BY timestamp DESC LIMIT 10""", (k,))
            instances = [{
                "message_id": r[0], "chat_jid": r[1], "filename": r[2],
                "timestamp": r[3], "file_length": r[4],
            } for r in cur2.fetchall()]
            out.append({
                "key_type": key_type,
                "key": (k[:32] + "...") if key_type == "sha256" and k and len(k) > 32 else k,
                "count": n, "total_bytes": total_bytes, "instances": instances,
            })
    finally:
        conn.close()
    return {"source": LOCAL_NOTE, "duplicate_groups": len(out), "groups": out}


def get_group_admin_directory(group_jid: str) -> Dict[str, Any]:
    """Owner/admins/super-admins of a group, structured. Uses the existing
    read-only bridge action get_group_info (live data, not the local store)."""
    info = api_action("get_group_info", chat_jid=group_jid)
    data = info.get("data") or {}
    if not data:
        return {"success": False, "message": info.get("message") or "group info unavailable",
                "group_jid": group_jid}
    lidmap = _lid_map()
    def person(p):
        jid = str(p.get("jid") or "")
        lid = str(p.get("lid") or "")
        phone = str(p.get("phone_number") or "")
        if (not phone or phone.endswith("@lid")) and lid:
            pn = lidmap.get(lid.split("@")[0].split(":")[0])
            if pn:
                phone = pn
        return {"jid": jid, "lid": lid, "phone_number": phone,
                "display_name": p.get("display_name")}
    parts = data.get("participants") or []
    owner_jid = str(data.get("owner_jid") or "")
    owner = None
    admins, supers = [], []
    for p in parts:
        entry = person(p)
        if str(p.get("jid") or "") == owner_jid and owner is None:
            owner = entry
        if p.get("is_super_admin"):
            supers.append(entry)
        elif p.get("is_admin"):
            admins.append(entry)
    if owner is None and owner_jid:
        owner = {"jid": owner_jid, "lid": "", "phone_number": str(data.get("owner_pn") or ""),
                 "display_name": None, "note": "owner not in participant list"}
    return {"success": True, "group_jid": group_jid, "group_name": data.get("name"),
            "participant_count": data.get("participant_count"),
            "owner": owner, "super_admins": supers, "admins": admins,
            "admin_total": len(supers) + len(admins)}


def find_unanswered_group_questions(group_jid: str, hours_back: int = 48) -> Dict[str, Any]:
    """HEURISTIC over the LOCAL store: messages in the group containing '?'
    (not sent by me) after which NO later message from a different sender
    exists in the stored history. A later message is treated as 'the topic
    moved on / someone responded' — it does not prove the question itself
    was answered."""
    conn = _conn()
    try:
        cur = conn.execute(
            """SELECT id, sender, timestamp, content FROM messages
               WHERE chat_jid = ? AND is_from_me = 0 AND content LIKE '%?%'
                 AND timestamp >= ? ORDER BY timestamp ASC""",
            (group_jid, _cutoff(hours_back / 24.0)),
        )
        questions = cur.fetchall()
        out = []
        for mid, sender, ts, content in questions:
            cur2 = conn.execute(
                """SELECT COUNT(*) FROM messages WHERE chat_jid = ? AND timestamp > ?
                   AND (is_from_me = 1 OR sender != ?)""",
                (group_jid, ts, sender),
            )
            if cur2.fetchone()[0] == 0:
                out.append({"message_id": mid, "sender": sender, "timestamp": ts,
                            "question": _snippet(content or "", width=300)})
        names = _chat_names(conn)
    finally:
        conn.close()
    return {"source": LOCAL_NOTE,
            "heuristic": "question = incoming message containing '?'; unanswered = no later message from a different sender (or from me) anywhere later in the stored history of this group",
            "group_jid": group_jid, "group_name": names.get(group_jid, ""),
            "hours_back": hours_back, "count": len(out), "questions": out}
