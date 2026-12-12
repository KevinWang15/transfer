#!/usr/bin/env bash
# Uploads a file of any size to a Transfer session, resuming after network
# failures until it is done. Needs bash and curl. The app serves this script
# at <app URL>/cli/upload-resumable.sh; its API dialog shows the command.
#
#   export TRANSFER_URL=https://transfer.example.com
#   export TRANSFER_SESSION=my-session
#   read -rs -p "Session password: " TRANSFER_PASSWORD; echo; export TRANSFER_PASSWORD
#   ./upload-resumable.sh ./big-file.iso
#
# To continue an earlier upload, pass its ID: ./upload-resumable.sh FILE ID
set -euo pipefail

file="${1:?usage: upload-resumable.sh FILE [UPLOAD_ID]}"
upload_id="${2:-}"
base="${TRANSFER_URL:?set TRANSFER_URL}"
: "${TRANSFER_SESSION:?set TRANSFER_SESSION}" "${TRANSFER_PASSWORD:?set TRANSFER_PASSWORD}"
size="$(wc -c < "$file" | tr -d ' ')"
name="$(basename "$file")"

# The password goes to curl in a private config file, never on the command
# line. (Not on stdin: uploads stream the file body through stdin.)
auth="$(mktemp)"
trap 'rm -f "$auth"' EXIT
chmod 600 "$auth"
printf 'user = "%s:%s"\n' "$TRANSFER_SESSION" "$TRANSFER_PASSWORD" > "$auth"
api() {
  curl --silent --show-error --fail-with-body --config "$auth" "$@"
}
field() { sed -n "s/.*\"$1\":\\([^,}]*\\).*/\\1/p" | tr -d '"'; }

if [ -z "$upload_id" ]; then
  escaped_name="$(printf '%s' "$name" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  upload_id="$(api -H "Content-Type: application/json" \
    --data "{\"name\":\"$escaped_name\",\"size\":$size}" "$base/uploads" | field uploadId)"
  echo "upload $upload_id started (resume with: $0 $file $upload_id)" >&2
fi

for attempt in $(seq 1 1000); do
  status="$(api "$base/uploads/$upload_id")" || { sleep 5; continue; }
  if [ "$(printf '%s' "$status" | field completed)" = "true" ]; then
    printf '%s\n' "$status"
    exit 0
  fi
  offset="$(printf '%s' "$status" | field offset)"
  echo "sending from byte $offset of $size" >&2
  # tail streams the rest of the file without reading it into memory.
  if result="$(tail -c +"$((offset + 1))" "$file" |
    api -X PATCH -H "Upload-Offset: $offset" \
      -H "Content-Type: application/octet-stream" -T - "$base/uploads/$upload_id")"; then
    if [ "$(printf '%s' "$result" | field completed)" = "true" ]; then
      printf '%s\n' "$result"
      exit 0
    fi
  fi
  sleep "$(( attempt < 6 ? attempt * 2 : 15 ))"
done
echo "giving up after repeated failures; resume later with: $0 $file $upload_id" >&2
exit 1
