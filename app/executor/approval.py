"""对站点、动作、参数和预检版本签名。"""

import hashlib
import hmac
import json
import time


def sign_approval(secret, ticket_id, site_id, action, params, expected_state_hash):
    expires_at = int(time.time()) + 600
    payload = "|".join((ticket_id, site_id, action,
                        json.dumps(params, ensure_ascii=False, sort_keys=True, separators=(",", ":")),
                        expected_state_hash, str(expires_at)))
    signature = hmac.new(secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
    return {"ticket_id": ticket_id, "expected_state_hash": expected_state_hash,
            "expires_at": expires_at, "signature": signature}
