#!/bin/sh
set -eu

python3 - <<'PY'
import os
import re
import string
from pathlib import Path

required = ("HALONET_USERNAME", "HALONET_PASSWORD", "OPENAI_PROJECT_ID")
missing = [name for name in required if not os.getenv(name)]
if missing:
    raise SystemExit(f"Missing required environment variable(s): {', '.join(missing)}")

openai_project_id = os.getenv("OPENAI_PROJECT_ID", "").strip()
if not re.fullmatch(r"proj_[A-Za-z0-9_-]+", openai_project_id):
    raise SystemExit("OPENAI_PROJECT_ID must look like proj_...")

os.environ.setdefault("ASTERISK_RTP_KEEPALIVE", "5")
os.environ.setdefault("ASTERISK_RTP_START", "10000")
os.environ.setdefault("ASTERISK_RTP_END", "10100")

external_ip = os.getenv("ASTERISK_EXTERNAL_IP", "").strip()
external_media = (os.getenv("ASTERISK_EXTERNAL_MEDIA_ADDRESS") or external_ip).strip()
external_signaling = (os.getenv("ASTERISK_EXTERNAL_SIGNALING_ADDRESS") or external_ip).strip()
external_signaling_port = os.getenv("ASTERISK_EXTERNAL_SIGNALING_PORT", "").strip()
local_nets = os.getenv("ASTERISK_LOCAL_NET", "").strip()

nat_options = []
if external_media:
    nat_options.append(f"external_media_address={external_media}")
if external_signaling:
    nat_options.append(f"external_signaling_address={external_signaling}")
if external_signaling_port:
    nat_options.append(f"external_signaling_port={external_signaling_port}")
for local_net in local_nets.replace(",", " ").split():
    nat_options.append(f"local_net={local_net}")
os.environ["PJSIP_TRANSPORT_NAT_OPTIONS"] = "\n".join(nat_options)

for template_name, target_name in (
    ("/etc/asterisk/pjsip.conf.template", "/etc/asterisk/pjsip.conf"),
    ("/etc/asterisk/rtp.conf.template", "/etc/asterisk/rtp.conf"),
):
    template_path = Path(template_name)
    if template_path.exists():
        target_path = Path(target_name)
        target_path.write_text(string.Template(template_path.read_text()).substitute(os.environ))
PY

exec /usr/local/bin/entrypoint.sh "$@"
