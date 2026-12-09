#!/bin/sh
set -eu
cd "$(dirname "$0")"
CC=${CC:-cc}
"$CC" ${CFLAGS:-} -O2 -Wall -Wextra -Werror -o netsnmp-worker netsnmp_worker.c \
  $(net-snmp-config --cflags) $(pkg-config --cflags json-c) \
  $(net-snmp-config --libs) $(pkg-config --libs json-c)
chmod 0750 netsnmp-worker
