#!/usr/bin/env bash
# Starts (or stops) a throwaway S3-compatible server for the integration suite.
#
#   scripts/s3-server.sh up     start it and print the env the suite wants
#   scripts/s3-server.sh down   remove the container
#
# The bucket is NOT created here: the suite creates it with a signed PUT built
# by the library's own signer, so this script needs no `mc`, no AWS CLI, and no
# per-vendor client.
#
# The default image is SeaweedFS because it is what the round trip was actually
# verified against - it enforces SigV4 presigned signatures, including the
# content-length and content-type bindings the negative tests rely on. An S3
# *mock* will not do: mocks accept any signature, so the negative tests would
# fail against one while the library was behaving correctly. To run against
# anything else, start it yourself and set the UPLIFTY_IT_* variables.
set -euo pipefail

readonly NAME=uplifty-it-s3
readonly PORT="${UPLIFTY_IT_PORT:-8333}"
readonly KEY=uplifty
readonly SECRET=uplifty-secret
readonly BUCKET=uplifty-test
# Pinned, not `latest`: 4.50 is the version the round trip was verified against,
# and an integration suite that silently follows a moving tag turns an upstream
# change into a failure in our own code.
readonly IMAGE="${UPLIFTY_IT_IMAGE:-chrislusf/seaweedfs:4.50}"

case "${1:-up}" in
  down) docker rm -fv "$NAME" >/dev/null 2>&1 || true; echo "removed $NAME"; exit 0 ;;
  up) ;;
  *) echo "usage: $0 [up|down]" >&2; exit 2 ;;
esac

CONFIG="$(mktemp -d)/s3.json"
cat > "$CONFIG" <<JSON
{
  "identities": [
    {
      "name": "uplifty",
      "credentials": [{ "accessKey": "$KEY", "secretKey": "$SECRET" }],
      "actions": ["Admin", "Read", "Write", "List", "Tagging"]
    }
  ]
}
JSON

# -v: the image declares an anonymous volume, which otherwise outlives every run.
docker rm -fv "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -p "$PORT:8333" -v "$CONFIG:/etc/s3.json:ro" \
  "$IMAGE" server -s3 -s3.port=8333 -s3.config=/etc/s3.json -dir=/data >/dev/null

# Poll instead of sleeping: a cold start pulls an image, so the readiness delay
# is not a constant. An unsigned request answering 403 proves the port is
# listening and the server is enforcing auth - but NOT that it can serve
# objects yet, since the filer finishes coming up afterwards. Real readiness is
# proven by the suite's own retrying signed bucket PUT; this loop only waits for
# something to answer, so the suite does not start against a closed port.
ready=0
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" 2>/dev/null || true)"
  if [[ "$code" == "403" || "$code" == "200" ]]; then ready=1; break; fi
  sleep 1
done
if (( ! ready )); then
  echo "S3 server did not become ready on port $PORT" >&2
  docker logs "$NAME" >&2 || true
  exit 1
fi

cat <<ENV
S3 server ready ($IMAGE). Export these, then: npm run test:integration

export UPLIFTY_IT_ENDPOINT=http://127.0.0.1:$PORT
export UPLIFTY_IT_KEY=$KEY
export UPLIFTY_IT_SECRET=$SECRET
export UPLIFTY_IT_BUCKET=$BUCKET
ENV
