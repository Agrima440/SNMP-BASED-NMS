/* Persistent JSON-lines SNMP worker using the Net-SNMP C API.
 * Build dependencies: libsnmp-dev, libjson-c-dev, pkg-config, C compiler.
 */
#define _POSIX_C_SOURCE 200809L
#include <net-snmp/net-snmp-config.h>
#include <net-snmp/net-snmp-includes.h>
#include <json-c/json.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>

#define MAX_LINE (1024 * 1024)
#define MAX_ROWS 50000

static const char *strval(struct json_object *obj, const char *key, const char *fallback) {
    struct json_object *v = NULL;
    if (obj && json_object_object_get_ex(obj, key, &v) && json_object_is_type(v, json_type_string))
        return json_object_get_string(v);
    return fallback;
}
static int intval(struct json_object *obj, const char *key, int fallback) {
    struct json_object *v = NULL;
    if (obj && json_object_object_get_ex(obj, key, &v) && json_object_is_type(v, json_type_int))
        return json_object_get_int(v);
    return fallback;
}
static void add_error(struct json_object *out, const char *code, const char *message) {
    json_object_object_add(out, "ok", json_object_new_boolean(FALSE));
    json_object_object_add(out, "error", json_object_new_string(message ? message : "SNMP request failed"));
    json_object_object_add(out, "error_code", json_object_new_string(code));
}
static const char *error_name(int status) {
    switch (status) {
        case STAT_TIMEOUT: return "timeout";
        case STAT_ERROR: return "protocol_error";
        default: return "transport_error";
    }
}
static struct json_object *varbind_json(netsnmp_variable_list *var) {
    char oidbuf[SPRINT_MAX_LEN];
    snprint_objid(oidbuf, sizeof(oidbuf), var->name, var->name_length);
    struct json_object *row = json_object_new_object();
    json_object_object_add(row, "oid", json_object_new_string(oidbuf));
    char value[SPRINT_MAX_LEN];
    snprint_value(value, sizeof(value), var->name, var->name_length, var);
    json_object_object_add(row, "value", json_object_new_string(value));
    json_object_object_add(row, "type", json_object_new_int(var->type));
    return row;
}
static int parse_oid(const char *text, oid *name, size_t *length) {
    if (!text || !*text) return 0;
    *length = MAX_OID_LEN;
    return read_objid(text, name, length) != 0;
}
static netsnmp_session *open_session(struct json_object *req, char *err, size_t errlen) {
    const char *host = strval(req, "host", "");
    const char *version = strval(req, "version", "2c");
    if (!*host) { snprintf(err, errlen, "host is required"); return NULL; }
    if (strcmp(version, "1") && strcmp(version, "2c") && strcmp(version, "3")) {
        snprintf(err, errlen, "unsupported SNMP version"); return NULL;
    }
    struct json_object *cred = NULL; json_object_object_get_ex(req, "credentials", &cred);
    if (!strcmp(version, "1") || !strcmp(version, "2c")) {
        if (!*strval(cred, "community", "")) { snprintf(err, errlen, "community is required"); return NULL; }
    } else if (!strcmp(version, "3")) {
        const char *level = strval(cred, "security_level", "authPriv");
        if (strcmp(level, "noAuthNoPriv") && strcmp(level, "authNoPriv") && strcmp(level, "authPriv")) {
            snprintf(err, errlen, "invalid SNMPv3 security level"); return NULL;
        }
        if (!*strval(cred, "username", "")) { snprintf(err, errlen, "SNMPv3 username is required"); return NULL; }
        if (strcmp(level, "noAuthNoPriv")) {
            const char *auth = strval(cred, "auth_protocol", "SHA");
            if (!*strval(cred, "auth_password", "")) { snprintf(err, errlen, "SNMPv3 authentication password is required"); return NULL; }
            if (strcmp(auth, "SHA") && strcmp(auth, "SHA224") && strcmp(auth, "SHA256") && strcmp(auth, "SHA384") && strcmp(auth, "SHA512")) { snprintf(err, errlen, "unsupported authentication protocol"); return NULL; }
            if (!strcmp(level, "authPriv") && !*strval(cred, "privacy_password", "")) {
                snprintf(err, errlen, "SNMPv3 privacy password is required"); return NULL;
            }
            const char *priv = strval(cred, "priv_protocol", "AES");
            if (!strcmp(level, "authPriv") && strcmp(priv, "AES") && strcmp(priv, "AES192") && strcmp(priv, "AES256")) {
                snprintf(err, errlen, "unsupported privacy protocol"); return NULL;
            }
        }
    }
    netsnmp_session session; snmp_sess_init(&session);
    session.peername = strdup(host);
    session.contextName = strdup(strval(req, "context_name", ""));
    session.contextNameLen = strlen(session.contextName ? session.contextName : "");
    session.timeout = (long)intval(req, "timeout_us", 2000000);
    session.retries = intval(req, "retries", 1);
    if (!strcmp(version, "1")) {
        session.version = SNMP_VERSION_1;
        const char *community = strval(cred, "community", "");
        session.community = (u_char *)strdup(community); session.community_len = strlen(community);
    } else if (!strcmp(version, "2c")) {
        session.version = SNMP_VERSION_2c;
        const char *community = strval(cred, "community", "");
        session.community = (u_char *)strdup(community); session.community_len = strlen(community);
    } else if (!strcmp(version, "3")) {
        const char *level = strval(cred, "security_level", "authPriv");
        session.version = SNMP_VERSION_3;
        session.securityName = strdup(strval(cred, "username", ""));
        if (!session.peername || !session.securityName || !session.contextName) {
            snprintf(err, errlen, "could not allocate SNMP session configuration");
            free(session.peername); free(session.securityName); free(session.contextName); return NULL;
        }
        session.securityNameLen = strlen(session.securityName ? session.securityName : "");
        if (!strcmp(level, "noAuthNoPriv")) session.securityLevel = SNMP_SEC_LEVEL_NOAUTH;
        else if (!strcmp(level, "authNoPriv")) session.securityLevel = SNMP_SEC_LEVEL_AUTHNOPRIV;
        else if (!strcmp(level, "authPriv")) session.securityLevel = SNMP_SEC_LEVEL_AUTHPRIV;
        else { snprintf(err, errlen, "invalid SNMPv3 security level"); return NULL; }
        if (strcmp(level, "noAuthNoPriv")) {
            const char *auth = strval(cred, "auth_protocol", "SHA");
            const char *pass = strval(cred, "auth_password", "");
            session.securityAuthKeyLen = USM_AUTH_KU_LEN;
            session.securityAuthProto = (oid *)usmHMACSHA1AuthProtocol;
            session.securityAuthProtoLen = OID_LENGTH(usmHMACSHA1AuthProtocol);
            if (!strcmp(auth, "SHA224")) {
                session.securityAuthProto = (oid *)usmHMAC128SHA224AuthProtocol;
                session.securityAuthProtoLen = OID_LENGTH(usmHMAC128SHA224AuthProtocol);
            } else if (!strcmp(auth, "SHA256")) {
                session.securityAuthProto = (oid *)usmHMAC192SHA256AuthProtocol;
                session.securityAuthProtoLen = OID_LENGTH(usmHMAC192SHA256AuthProtocol);
            } else if (!strcmp(auth, "SHA384")) {
                session.securityAuthProto = (oid *)usmHMAC256SHA384AuthProtocol;
                session.securityAuthProtoLen = OID_LENGTH(usmHMAC256SHA384AuthProtocol);
            } else if (!strcmp(auth, "SHA512")) {
                session.securityAuthProto = (oid *)usmHMAC384SHA512AuthProtocol;
                session.securityAuthProtoLen = OID_LENGTH(usmHMAC384SHA512AuthProtocol);
            } else if (strcmp(auth, "SHA")) { snprintf(err, errlen, "unsupported authentication protocol"); return NULL; }
            if (generate_Ku(session.securityAuthProto, session.securityAuthProtoLen,
                            (u_char *)pass, strlen(pass), session.securityAuthKey,
                            &session.securityAuthKeyLen) != SNMPERR_SUCCESS) {
                snprintf(err, errlen, "could not derive SNMPv3 authentication key");
                free(session.peername); free(session.securityName); free(session.contextName); return NULL;
            }
            if (!strcmp(level, "authPriv")) {
                const char *privpass = strval(cred, "privacy_password", "");
                session.securityPrivProto = (oid *)usmAESPrivProtocol;
                session.securityPrivProtoLen = OID_LENGTH(usmAESPrivProtocol);
                const char *priv = strval(cred, "priv_protocol", "AES");
                if (!strcmp(priv, "AES192")) {
                    session.securityPrivProto = (oid *)usmAES192PrivProtocol;
                    session.securityPrivProtoLen = OID_LENGTH(usmAES192PrivProtocol);
                } else if (!strcmp(priv, "AES256")) {
                    session.securityPrivProto = (oid *)usmAES256PrivProtocol;
                    session.securityPrivProtoLen = OID_LENGTH(usmAES256PrivProtocol);
                }
                session.securityPrivKeyLen = USM_PRIV_KU_LEN;
                if (generate_Ku(session.securityAuthProto, session.securityAuthProtoLen,
                                (u_char *)privpass, strlen(privpass), session.securityPrivKey,
                                &session.securityPrivKeyLen) != SNMPERR_SUCCESS) {
                    snprintf(err, errlen, "could not derive SNMPv3 privacy key");
                    free(session.peername); free(session.securityName); free(session.contextName); return NULL;
                }
            }
        }
    } else { snprintf(err, errlen, "unsupported SNMP version"); return NULL; }
    netsnmp_session *opened = snmp_open(&session);
    free(session.peername);
    free(session.contextName);
    free(session.community);
    free(session.securityName);
    return opened;
}
static struct json_object *handle(struct json_object *req) {
    struct json_object *out = json_object_new_object();
    struct json_object *rows = json_object_new_array();
    json_object_object_add(out, "id", json_object_get(json_object_object_get(req, "id")));
    char err[256] = {0};
    netsnmp_session *session = open_session(req, err, sizeof(err));
    if (!session) { add_error(out, "configuration_error", err); json_object_put(rows); return out; }
    const char *op = strval(req, "operation", "get");
    if (!strcmp(op, "getbulk") && !strcmp(strval(req, "version", "2c"), "1")) {
        snmp_close(session); add_error(out, "unsupported_operation", "GETBULK requires SNMPv2c or SNMPv3");
        json_object_put(rows); return out;
    }
    const char *oidtext = strval(req, "oid", "");
    oid root[MAX_OID_LEN]; size_t rootlen = 0;
    if (!parse_oid(oidtext, root, &rootlen)) {
        snmp_close(session); add_error(out, "invalid_oid", "OID must be a valid numeric object identifier"); json_object_put(rows); return out;
    }
    int max_rows = intval(req, "max_rows", 10000);
    if (max_rows < 1) max_rows = 1;
    if (max_rows > MAX_ROWS) max_rows = MAX_ROWS;
    int done = 0; int status_error = 0;
    const char *error_code = "snmp_error";
    oid cursor[MAX_OID_LEN]; size_t cursorlen = rootlen; memcpy(cursor, root, rootlen * sizeof(oid));
    while (!done && json_object_array_length(rows) < (size_t)max_rows) {
        int walk_uses_bulk = !strcmp(op, "walk") && strcmp(strval(req, "version", "2c"), "1");
        int command = !strcmp(op, "get") ? (int)SNMP_MSG_GET :
            ((!strcmp(op, "getnext") || !strcmp(op, "walk")) && !walk_uses_bulk ? (int)SNMP_MSG_GETNEXT :
             ((!strcmp(op, "getbulk") || walk_uses_bulk) ? (int)SNMP_MSG_GETBULK : -1));
        netsnmp_pdu *pdu = command == -1 ? NULL : snmp_pdu_create(command);
        if (!pdu || pdu->command == -1) { if (pdu) snmp_free_pdu(pdu); status_error = 1; snprintf(err, sizeof(err), "unsupported operation"); break; }
        if (!strcmp(op, "getbulk") || walk_uses_bulk) {
            int non_repeaters = intval(req, "non_repeaters", 0);
            int max_repetitions = intval(req, "max_repetitions", 25);
            if (non_repeaters < 0) non_repeaters = 0;
            if (non_repeaters > 100) non_repeaters = 100;
            if (max_repetitions < 1) max_repetitions = 1;
            if (max_repetitions > 100) max_repetitions = 100;
            pdu->non_repeaters = non_repeaters;
            pdu->max_repetitions = max_repetitions;
        }
        snmp_add_null_var(pdu, cursor, cursorlen);
        netsnmp_pdu *response = NULL;
        int rc = snmp_synch_response(session, pdu, &response);
        if (rc != STAT_SUCCESS || !response) {
            status_error = 1;
            error_code = rc == STAT_TIMEOUT ? "timeout" :
                         (rc == STAT_ERROR ? "protocol_error" : "transport_error");
            snprintf(err, sizeof(err), "Net-SNMP request failed (%s)", error_name(rc));
            if (response) snmp_free_pdu(response);
            break;
        }
        if (response->errstat != SNMP_ERR_NOERROR) {
            status_error = 1; snprintf(err, sizeof(err), "SNMP error: %s", snmp_errstring(response->errstat));
            snmp_free_pdu(response); break;
        }
        netsnmp_variable_list *v = response->variables;
        if (!v) done = 1;
        for (; v; v = v->next_variable) {
            if (v->type == SNMP_NOSUCHOBJECT || v->type == SNMP_NOSUCHINSTANCE) {
                if (!strcmp(op, "get")) {
                    status_error = 1; error_code = "unsupported_oid";
                    snprintf(err, sizeof(err), "requested OID is not implemented by the agent");
                }
                done = 1; break;
            }
            if (v->type == SNMP_ENDOFMIBVIEW) { done = 1; break; }
            if (!strcmp(op, "walk")) {
                if (v->name_length <= rootlen || snmp_oid_compare(v->name, rootlen, root, rootlen) != 0) { done = 1; break; }
            }
            if (json_object_array_length(rows) >= (size_t)max_rows) { done = 1; break; }
            json_object_array_add(rows, varbind_json(v));
            if (!strcmp(op, "get")) { done = 1; break; }
            memcpy(cursor, v->name, v->name_length * sizeof(oid)); cursorlen = v->name_length;
        }
        snmp_free_pdu(response);
        if (strcmp(op, "walk") && strcmp(op, "getbulk")) done = 1;
    }
    snmp_close(session);
    if (status_error) add_error(out, error_code, err);
    else { json_object_object_add(out, "ok", json_object_new_boolean(TRUE)); json_object_object_add(out, "varbinds", rows); return out; }
    json_object_put(rows); return out;
}
int main(void) {
    SOCK_STARTUP; init_snmp("snmp-nms-worker");
    netsnmp_ds_set_boolean(NETSNMP_DS_LIBRARY_ID, NETSNMP_DS_LIB_PRINT_NUMERIC_OIDS, 1);
    char *line = NULL; size_t cap = 0;
    while (getline(&line, &cap, stdin) >= 0) {
        if (strlen(line) > MAX_LINE) { puts("{\"ok\":false,\"error_code\":\"request_too_large\",\"error\":\"request too large\"}"); fflush(stdout); continue; }
        struct json_tokener *tok = json_tokener_new();
        struct json_object *req = json_tokener_parse_ex(tok, line, (int)strlen(line));
        if (!req || json_tokener_get_error(tok) != json_tokener_success) {
            puts("{\"ok\":false,\"error_code\":\"invalid_json\",\"error\":\"invalid JSON request\"}"); fflush(stdout);
        } else {
            struct json_object *res = handle(req);
            puts(json_object_to_json_string_ext(res, JSON_C_TO_STRING_PLAIN)); fflush(stdout);
            json_object_put(res); json_object_put(req);
        }
        json_tokener_free(tok);
    }
    free(line); snmp_shutdown("snmp-nms-worker"); SOCK_CLEANUP; return 0;
}
