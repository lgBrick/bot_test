import base64
import hashlib
import hmac
import json
import os
import re
import time
from urllib.parse import parse_qsl

import ydb
import ydb.iam

# === КОНФИГУРАЦИЯ ИГР ===
# direction: 'desc' (больше = лучше) или 'asc' (меньше = лучше)
GAMES_CONFIG = {
    "2048": {
        "modes": {
            "classic": {"direction": "desc", "min_score": 1, "max_score": 10_000_000},
        }
    },
    "minesweeper": {
        "modes": {
            "beginner": {"direction": "asc", "min_score": 500, "max_score": 86_400_000},
            "amateur": {"direction": "asc", "min_score": 500, "max_score": 86_400_000},
            "expert": {"direction": "asc", "min_score": 500, "max_score": 86_400_000},
        }
    },
}

TOP_LIMIT = 10
ADMIN_LIST_LIMIT = 200
MAX_NAME_LEN = 64
PHONE_RE = re.compile(r"(?<!\w)(\+?\d[\d\s\-()]{5,}\d)(?!\w)")

# === НАСТРОЙКИ ОКРУЖЕНИЯ ===
BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()
ALLOWED_ORIGIN = os.getenv("ALLOWED_ORIGIN", "https://lgbrick.github.io").strip()
INIT_DATA_MAX_AGE = int(os.getenv("INIT_DATA_MAX_AGE", "86400"))
ADMIN_IDS = {
    int(part.strip())
    for part in os.getenv("ADMIN_IDS", "1165862896").split(",")
    if part.strip().isdigit()
}

_pool = None


def get_pool():
    global _pool
    if _pool is not None:
        return _pool

    endpoint = os.getenv("YDB_ENDPOINT", "").strip()
    database = os.getenv("YDB_DATABASE", "").strip()
    if not endpoint or not database:
        raise RuntimeError("YDB_ENDPOINT and YDB_DATABASE env vars must be configured")

    driver = ydb.Driver(
        endpoint=endpoint,
        database=database,
        credentials=ydb.iam.MetadataUrlCredentials(),
    )
    driver.wait(fail_fast=True, timeout=5)
    _pool = ydb.SessionPool(driver)
    return _pool


def _cors_headers(origin):
    allowed = ALLOWED_ORIGIN
    if allowed == "*":
        allow_origin = "*"
    elif origin and origin in [o.strip() for o in allowed.split(",")]:
        allow_origin = origin
    else:
        allow_origin = allowed.split(",")[0].strip()

    return {
        "Access-Control-Allow-Origin": allow_origin,
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data",
        "Access-Control-Max-Age": "86400",
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
    }


def _response(status_code, payload, origin=""):
    return {
        "statusCode": status_code,
        "headers": _cors_headers(origin),
        "body": json.dumps(payload, ensure_ascii=False),
    }


def _get_header(event, name):
    headers = event.get("headers") or {}
    target = name.lower()
    for key, value in headers.items():
        if key.lower() == target:
            return value
    return ""


def _parse_json_body(event):
    body = event.get("body") or ""
    if not body:
        return {}
    if event.get("isBase64Encoded"):
        body = base64.b64decode(body).decode("utf-8")
    return json.loads(body)


def _decode_str(val):
    if isinstance(val, bytes):
        return val.decode("utf-8", errors="replace")
    return str(val)


def _mask_phone_match(match):
    raw = match.group(0)
    has_plus = raw.startswith("+")
    digits = re.sub(r"\D", "", raw)
    # Считаем телефоном: с '+' от 7 до 15 цифр, без '+' от 10 до 15 цифр
    min_len = 7 if has_plus else 10
    if not (min_len <= len(digits) <= 15):
        return raw
    keep_start = 3 if len(digits) >= 8 else 2
    keep_end = 2
    masked_len = max(3, len(digits) - keep_start - keep_end)
    prefix = ("+" if has_plus else "") + digits[:keep_start]
    return f"{prefix}{'*' * masked_len}{digits[-keep_end:]}"


def _mask_phone_numbers(text):
    if not text:
        return ""
    return PHONE_RE.sub(_mask_phone_match, str(text))


def _sanitize_name(user):
    first_name = (user.get("first_name") or "").strip()
    if not first_name:
        username = (user.get("username") or "").strip()
        first_name = f"@{username}" if username else "Игрок"
    first_name = _mask_phone_numbers(first_name).strip() or "Игрок"
    return first_name[:MAX_NAME_LEN]


def verify_telegram_init_data(init_data, bot_token=None, max_age=None):
    """
    Проверяет подпись Telegram WebApp initData (HMAC-SHA256) и возвращает dict пользователя.
    Возвращает None, если initData отсутствует, невалиден или просрочен.
    """
    token = bot_token if bot_token is not None else BOT_TOKEN
    if max_age is None:
        max_age = INIT_DATA_MAX_AGE

    if not init_data or not token:
        return None

    try:
        parsed = dict(parse_qsl(init_data, keep_blank_values=True))
    except Exception:
        return None

    received_hash = parsed.pop("hash", None)
    if not received_hash:
        return None

    if max_age and max_age > 0:
        try:
            auth_date = int(parsed.get("auth_date", "0"))
        except ValueError:
            return None
        if auth_date <= 0 or (time.time() - auth_date) > max_age:
            return None

    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(parsed.items()))
    secret_key = hmac.new(b"WebAppData", token.encode("utf-8"), hashlib.sha256).digest()
    computed_hash = hmac.new(
        secret_key, data_check_string.encode("utf-8"), hashlib.sha256
    ).hexdigest()

    if not hmac.compare_digest(computed_hash, received_hash):
        return None

    user_raw = parsed.get("user")
    if not user_raw:
        return None

    try:
        user = json.loads(user_raw)
    except (ValueError, TypeError):
        return None

    user_id = user.get("id")
    if not isinstance(user_id, int) or user_id <= 0:
        return None

    return {
        "id": user_id,
        "first_name": _sanitize_name(user),
    }


def _is_admin(user):
    return bool(user and user.get("id") in ADMIN_IDS)


def _validate_game_mode(game, mode):
    game_cfg = GAMES_CONFIG.get(game)
    if not game_cfg:
        return None
    return game_cfg["modes"].get(mode)


def _validate_score(mode_cfg, raw_score):
    if isinstance(raw_score, bool) or not isinstance(raw_score, (int, float)):
        return None
    score = int(round(raw_score))
    if score < mode_cfg["min_score"] or score > mode_cfg["max_score"]:
        return None
    return score


def _is_better(new_score, old_score, direction):
    if direction == "asc":
        return new_score < old_score
    return new_score > old_score


def _fetch_leaderboard_tx(
    session,
    game,
    mode,
    direction,
    current_user_id=None,
    limit=TOP_LIMIT,
    is_admin=False,
):
    order_sql = "ASC" if direction == "asc" else "DESC"
    cmp_sql = "<" if direction == "asc" else ">"

    top_query = session.prepare(f"""
        DECLARE $game AS Utf8;
        DECLARE $mode AS Utf8;
        DECLARE $limit AS Uint64;

        SELECT user_id, first_name, score, updated_at
        FROM leaderboard
        WHERE game = $game AND mode = $mode
        ORDER BY score {order_sql}, updated_at ASC
        LIMIT $limit;
    """)

    total_query = session.prepare("""
        DECLARE $game AS Utf8;
        DECLARE $mode AS Utf8;

        SELECT COUNT(*) AS total
        FROM leaderboard
        WHERE game = $game AND mode = $mode;
    """)

    tx = session.transaction(ydb.SerializableReadWrite())
    try:
        top_res = tx.execute(
            top_query,
            {"$game": game, "$mode": mode, "$limit": int(limit)},
        )
        total_res = tx.execute(total_query, {"$game": game, "$mode": mode})

        top = []
        me = None

        for idx, row in enumerate(top_res[0].rows):
            uid = int(row.user_id)
            is_me = current_user_id is not None and uid == current_user_id
            entry = {
                "rank": idx + 1,
                "userId": uid,
                "name": _mask_phone_numbers(_decode_str(row.first_name)),
                "score": int(row.score),
                "isMe": is_me,
            }
            top.append(entry)
            if is_me:
                me = {
                    "rank": entry["rank"],
                    "userId": entry["userId"],
                    "name": entry["name"],
                    "score": entry["score"],
                }

        if current_user_id is not None and me is None:
            me_query = session.prepare("""
                DECLARE $game AS Utf8;
                DECLARE $mode AS Utf8;
                DECLARE $user_id AS Int64;

                SELECT user_id, first_name, score, updated_at
                FROM leaderboard
                WHERE game = $game AND mode = $mode AND user_id = $user_id;
            """)
            me_res = tx.execute(
                me_query,
                {"$game": game, "$mode": mode, "$user_id": current_user_id},
            )
            if me_res[0].rows:
                row = me_res[0].rows[0]
                my_score = int(row.score)
                my_updated = int(row.updated_at)

                rank_query = session.prepare(f"""
                    DECLARE $game AS Utf8;
                    DECLARE $mode AS Utf8;
                    DECLARE $score AS Int64;
                    DECLARE $updated_at AS Uint64;

                    SELECT COUNT(*) AS better_cnt
                    FROM leaderboard
                    WHERE game = $game
                      AND mode = $mode
                      AND (
                          score {cmp_sql} $score
                          OR (score = $score AND updated_at < $updated_at)
                      );
                """)
                rank_res = tx.execute(
                    rank_query,
                    {
                        "$game": game,
                        "$mode": mode,
                        "$score": my_score,
                        "$updated_at": my_updated,
                    },
                )
                better_cnt = int(rank_res[0].rows[0].better_cnt)
                me = {
                    "rank": better_cnt + 1,
                    "userId": int(row.user_id),
                    "name": _mask_phone_numbers(_decode_str(row.first_name)),
                    "score": my_score,
                }

        total = int(total_res[0].rows[0].total)
        tx.commit()

        return {
            "game": game,
            "mode": mode,
            "order": direction,
            "total": total,
            "isAdmin": bool(is_admin),
            "top": top,
            "me": me,
        }
    except Exception:
        tx.rollback()
        raise


def _upsert_score_tx(session, game, mode, direction, user, score):
    now_ms = int(time.time() * 1000)

    select_query = session.prepare("""
        DECLARE $game AS Utf8;
        DECLARE $mode AS Utf8;
        DECLARE $user_id AS Int64;

        SELECT score, first_name
        FROM leaderboard
        WHERE game = $game AND mode = $mode AND user_id = $user_id;
    """)

    upsert_query = session.prepare("""
        DECLARE $game AS Utf8;
        DECLARE $mode AS Utf8;
        DECLARE $user_id AS Int64;
        DECLARE $first_name AS Utf8;
        DECLARE $score AS Int64;
        DECLARE $updated_at AS Uint64;

        UPSERT INTO leaderboard (game, mode, user_id, first_name, score, updated_at)
        VALUES ($game, $mode, $user_id, $first_name, $score, $updated_at);
    """)

    rename_query = session.prepare("""
        DECLARE $game AS Utf8;
        DECLARE $mode AS Utf8;
        DECLARE $user_id AS Int64;
        DECLARE $first_name AS Utf8;

        UPDATE leaderboard
        SET first_name = $first_name
        WHERE game = $game AND mode = $mode AND user_id = $user_id;
    """)

    tx = session.transaction(ydb.SerializableReadWrite())
    try:
        res = tx.execute(
            select_query,
            {"$game": game, "$mode": mode, "$user_id": user["id"]},
        )

        updated = False
        if not res[0].rows:
            tx.execute(
                upsert_query,
                {
                    "$game": game,
                    "$mode": mode,
                    "$user_id": user["id"],
                    "$first_name": user["first_name"],
                    "$score": score,
                    "$updated_at": now_ms,
                },
            )
            updated = True
        else:
            existing = res[0].rows[0]
            old_score = int(existing.score)
            old_name = _decode_str(existing.first_name)

            if _is_better(score, old_score, direction):
                tx.execute(
                    upsert_query,
                    {
                        "$game": game,
                        "$mode": mode,
                        "$user_id": user["id"],
                        "$first_name": user["first_name"],
                        "$score": score,
                        "$updated_at": now_ms,
                    },
                )
                updated = True
            elif old_name != user["first_name"]:
                tx.execute(
                    rename_query,
                    {
                        "$game": game,
                        "$mode": mode,
                        "$user_id": user["id"],
                        "$first_name": user["first_name"],
                    },
                )

        tx.commit()
        return updated
    except Exception:
        tx.rollback()
        raise


def _delete_record_tx(session, game, mode, user_id):
    delete_query = session.prepare("""
        DECLARE $game AS Utf8;
        DECLARE $mode AS Utf8;
        DECLARE $user_id AS Int64;

        DELETE FROM leaderboard
        WHERE game = $game AND mode = $mode AND user_id = $user_id;
    """)

    tx = session.transaction(ydb.SerializableReadWrite())
    try:
        tx.execute(
            delete_query,
            {"$game": game, "$mode": mode, "$user_id": user_id},
        )
        tx.commit()
    except Exception:
        tx.rollback()
        raise


def _delete_games_tx(session, user_id, games):
    delete_query = session.prepare("""
        DECLARE $game AS Utf8;
        DECLARE $mode AS Utf8;
        DECLARE $user_id AS Int64;

        DELETE FROM leaderboard
        WHERE game = $game AND mode = $mode AND user_id = $user_id;
    """)

    tx = session.transaction(ydb.SerializableReadWrite())
    try:
        for game in games:
            modes = GAMES_CONFIG[game]["modes"].keys()
            for mode in modes:
                tx.execute(
                    delete_query,
                    {"$game": game, "$mode": mode, "$user_id": user_id},
                )
        tx.commit()
    except Exception:
        tx.rollback()
        raise


def handler(event, context):
    origin = _get_header(event, "origin")
    method = (event.get("httpMethod") or "GET").upper()

    if method == "OPTIONS":
        return {"statusCode": 204, "headers": _cors_headers(origin), "body": ""}

    init_data = _get_header(event, "x-telegram-init-data")

    try:
        if method == "GET":
            params = event.get("queryStringParameters") or {}
            game = (params.get("game") or "").strip()
            mode = (params.get("mode") or "").strip()
            mode_cfg = _validate_game_mode(game, mode)
            if not mode_cfg:
                return _response(400, {"error": "Invalid game or mode"}, origin)

            user = verify_telegram_init_data(init_data)
            user_id = user["id"] if user else None
            is_admin = _is_admin(user)
            fetch_all = is_admin and str(params.get("all") or "").strip() == "1"
            limit = ADMIN_LIST_LIMIT if fetch_all else TOP_LIMIT

            pool = get_pool()
            data = pool.retry_operation_sync(
                lambda session: _fetch_leaderboard_tx(
                    session,
                    game,
                    mode,
                    mode_cfg["direction"],
                    user_id,
                    limit=limit,
                    is_admin=is_admin,
                )
            )
            return _response(200, data, origin)

        if method == "POST":
            user = verify_telegram_init_data(init_data)
            if not user:
                return _response(401, {"error": "Invalid Telegram initData"}, origin)

            try:
                body = _parse_json_body(event)
            except (ValueError, TypeError):
                return _response(400, {"error": "Invalid JSON body"}, origin)

            game = str(body.get("game") or "").strip()
            mode = str(body.get("mode") or "").strip()
            mode_cfg = _validate_game_mode(game, mode)
            if not mode_cfg:
                return _response(400, {"error": "Invalid game or mode"}, origin)

            score = _validate_score(mode_cfg, body.get("score"))
            if score is None:
                return _response(400, {"error": "Invalid score"}, origin)

            is_admin = _is_admin(user)
            pool = get_pool()
            updated = pool.retry_operation_sync(
                lambda session: _upsert_score_tx(
                    session, game, mode, mode_cfg["direction"], user, score
                )
            )
            leaderboard = pool.retry_operation_sync(
                lambda session: _fetch_leaderboard_tx(
                    session,
                    game,
                    mode,
                    mode_cfg["direction"],
                    user["id"],
                    is_admin=is_admin,
                )
            )
            return _response(
                200, {"updated": updated, "leaderboard": leaderboard}, origin
            )

        if method == "DELETE":
            user = verify_telegram_init_data(init_data)
            if not user:
                return _response(401, {"error": "Invalid Telegram initData"}, origin)

            params = event.get("queryStringParameters") or {}
            body = None

            def _get_json_body():
                nonlocal body
                if body is None:
                    body = _parse_json_body(event)
                return body

            raw_target_uid = (params.get("target_user_id") or "").strip()
            if not raw_target_uid and (event.get("body") or ""):
                try:
                    parsed_body = _get_json_body()
                    val = parsed_body.get("target_user_id")
                    if val is None:
                        val = parsed_body.get("user_id")
                    if val is not None:
                        raw_target_uid = str(val).strip()
                except (ValueError, TypeError):
                    return _response(400, {"error": "Invalid JSON body"}, origin)

            # Админское удаление чужой записи (один рекорд или все режимы указанных игр)
            if raw_target_uid:
                if not _is_admin(user):
                    return _response(403, {"error": "Admin access required"}, origin)
                try:
                    target_user_id = int(raw_target_uid)
                except ValueError:
                    return _response(400, {"error": "Invalid target_user_id"}, origin)
                if target_user_id <= 0:
                    return _response(400, {"error": "Invalid target_user_id"}, origin)

                game_param = (params.get("game") or "").strip()
                mode_param = (params.get("mode") or "").strip()
                if not game_param and body:
                    game_param = str(body.get("game") or "").strip()
                if not mode_param and body:
                    mode_param = str(body.get("mode") or "").strip()

                if game_param and mode_param:
                    mode_cfg = _validate_game_mode(game_param, mode_param)
                    if not mode_cfg:
                        return _response(400, {"error": "Invalid game or mode"}, origin)
                    pool = get_pool()
                    pool.retry_operation_sync(
                        lambda session: _delete_record_tx(
                            session, game_param, mode_param, target_user_id
                        )
                    )
                    return _response(
                        200,
                        {
                            "deleted": True,
                            "userId": target_user_id,
                            "game": game_param,
                            "mode": mode_param,
                        },
                        origin,
                    )

                games_param = (params.get("games") or "").strip()
                if games_param:
                    raw_games = [g.strip() for g in games_param.split(",") if g.strip()]
                elif body:
                    raw_games = body.get("games")
                else:
                    raw_games = None

                if not isinstance(raw_games, list) or not raw_games:
                    return _response(
                        400,
                        {"error": "Provide game+mode or non-empty games list"},
                        origin,
                    )

                valid_games = []
                for g in raw_games:
                    g_str = str(g).strip()
                    if g_str in GAMES_CONFIG and g_str not in valid_games:
                        valid_games.append(g_str)
                if not valid_games:
                    return _response(400, {"error": "No valid games provided"}, origin)

                pool = get_pool()
                pool.retry_operation_sync(
                    lambda session: _delete_games_tx(session, target_user_id, valid_games)
                )
                return _response(
                    200,
                    {"deleted": True, "userId": target_user_id, "games": valid_games},
                    origin,
                )

            raw_games = None

            games_param = (params.get("games") or "").strip()
            if games_param:
                raw_games = [g.strip() for g in games_param.split(",") if g.strip()]
            else:
                try:
                    raw_games = _get_json_body().get("games")
                except (ValueError, TypeError):
                    return _response(400, {"error": "Invalid JSON body"}, origin)

            if not isinstance(raw_games, list) or not raw_games:
                return _response(400, {"error": "games must be a non-empty list"}, origin)

            valid_games = []
            for g in raw_games:
                g_str = str(g).strip()
                if g_str in GAMES_CONFIG and g_str not in valid_games:
                    valid_games.append(g_str)

            if not valid_games:
                return _response(400, {"error": "No valid games provided"}, origin)

            pool = get_pool()
            pool.retry_operation_sync(
                lambda session: _delete_games_tx(session, user["id"], valid_games)
            )
            return _response(200, {"deleted": True, "games": valid_games}, origin)

        return _response(405, {"error": "Method not allowed"}, origin)

    except Exception as exc:
        print(f"[leaderboard error] {type(exc).__name__}: {exc}")
        return _response(500, {"error": "Internal server error"}, origin)
