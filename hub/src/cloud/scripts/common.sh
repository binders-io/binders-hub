# What every setup shares (hub/src/cloud/setup.ts puts it in each): telling the hub how it's going as it goes, and,
# where this shell can't reach the hub (a hub on a private network), saying so once and ending with one line for the
# person to paste back in the hub's page instead: what it made, sealed to the hub (X25519 with a key of this run's own,
# AES-256-CBC and HMAC-SHA256, by OpenSSL), so a secret in it is never in this shell's scrollback in the clear.
HEARD=1

json() { python3 -c 'import json,sys; print(json.dumps(dict(zip(sys.argv[1::2], sys.argv[2::2]))))' "$@"; }
tell() {
  [ "$HEARD" = 1 ] || return 0
  curl -fsS --connect-timeout 5 -m 30 -X POST "$HUB/api/cloud/setup/$CODE/report" -H 'content-type: application/json' --data "$1" >/dev/null 2>&1 || {
    HEARD=0
    printf '\n%s\n' 'This shell can’t reach the hub: it carries on, and gives you a line to paste back at the end.'
  }
}
say() { printf '\n\033[1m%s\033[0m\n' "$*"; tell "$(json step "$*")"; }
fail() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; tell "$(json failed "$*")"; exit 1; }

# What it made, sealed to the hub's key (SEAL, its public half), as one line of base64.
seal() {
  local d keys ek mk
  d=$(mktemp -d)
  printf '%s' "$SEAL" | base64 -d > "$d/hub.der"
  openssl pkey -pubin -inform DER -in "$d/hub.der" -out "$d/hub.pem" 2>/dev/null
  openssl genpkey -algorithm X25519 -out "$d/own.pem" 2>/dev/null
  openssl pkey -in "$d/own.pem" -pubout -outform DER 2>/dev/null | tail -c 32 > "$d/own.pub"
  openssl pkeyutl -derive -inkey "$d/own.pem" -peerkey "$d/hub.pem" -out "$d/shared" 2>/dev/null
  keys=$(openssl dgst -sha512 -binary "$d/shared" | od -An -v -tx1 | tr -d ' \n')
  ek=${keys:0:64}
  mk=${keys:64:64}
  openssl rand -out "$d/iv" 16
  printf '%s' "$1" | openssl enc -aes-256-cbc -K "$ek" -iv "$(od -An -v -tx1 "$d/iv" | tr -d ' \n')" -out "$d/sealed"
  cat "$d/iv" "$d/sealed" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$mk" -binary > "$d/mac"
  cat "$d/own.pub" "$d/iv" "$d/mac" "$d/sealed" | base64 | tr -d '\n'
  rm -rf "$d"
}

# The end: what it made, told to the hub, or given as the line to paste back.
finish() {
  if [ "$HEARD" = 1 ]; then
    say 'Telling the hub'
    tell "{\"result\":$1}"
  fi
  if [ "$HEARD" = 1 ]; then
    printf '\n\033[32m%s\033[0m\n' 'Done. The hub connects now: Settings → Cloud runners says when it’s ready.'
    return 0
  fi
  command -v openssl >/dev/null || fail 'This shell can’t reach the hub, and has no OpenSSL to seal what it made for you to paste.'
  printf '\n\033[32m%s\033[0m\n\n%s\n\n%s\n' 'Done. Paste this line in Settings → Cloud runners, where the hub asks for it:' "binders-setup:$(seal "$1")" 'Only the hub can read it.'
}
