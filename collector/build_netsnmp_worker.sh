#!/bin/sh
set -eu
cd "$(dirname "$0")"
CC=${CC:-cc}
NETSNMP_CONFIG=${NETSNMP_CONFIG:-net-snmp-config}

if ! command -v "$CC" >/dev/null 2>&1; then
  echo "error: C compiler '$CC' was not found (install build-essential)." >&2
  exit 1
fi
if ! command -v pkg-config >/dev/null 2>&1; then
  echo "error: pkg-config was not found (install pkg-config)." >&2
  exit 1
fi
if ! command -v "$NETSNMP_CONFIG" >/dev/null 2>&1; then
  echo "error: $NETSNMP_CONFIG was not found (install libsnmp-dev)." >&2
  exit 1
fi
if ! pkg-config --exists json-c; then
  echo "error: json-c development files were not found (install libjson-c-dev)." >&2
  exit 1
fi

NETSNMP_CFLAGS=$($NETSNMP_CONFIG --cflags)
NETSNMP_LIBS=$($NETSNMP_CONFIG --libs)
JSON_CFLAGS=$(pkg-config --cflags json-c)
JSON_LIBS=$(pkg-config --libs json-c)
OUTPUT=netsnmp-worker
rm -f "$OUTPUT"
if ! "$CC" ${CFLAGS:-} -O2 -Wall -Wextra -Werror -o "$OUTPUT" netsnmp_worker.c \
  $NETSNMP_CFLAGS $JSON_CFLAGS $NETSNMP_LIBS $JSON_LIBS; then
  rm -f "$OUTPUT"
  echo "error: Net-SNMP helper compilation failed; see compiler diagnostics above." >&2
  exit 1
fi
chmod 0750 netsnmp-worker
if [ ! -x "$OUTPUT" ]; then
  echo "error: compiler completed but '$OUTPUT' is not executable." >&2
  exit 1
fi
echo "built executable: $(pwd)/$OUTPUT"
