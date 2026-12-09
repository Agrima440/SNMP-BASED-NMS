import './env.js';
import { readFileSync } from 'node:fs';
import { Client } from '@opensearch-project/opensearch';

export const osUrl = process.env.OPENSEARCH_URL || 'http://127.0.0.1:9200';
const options = { node: osUrl, maxRetries: 3, requestTimeout: 10000 };
if (process.env.OPENSEARCH_USERNAME && process.env.OPENSEARCH_PASSWORD) {
  options.auth = { username: process.env.OPENSEARCH_USERNAME, password: process.env.OPENSEARCH_PASSWORD };
}
if (process.env.OPENSEARCH_CA_CERT) {
  options.ssl = { ca: readFileSync(process.env.OPENSEARCH_CA_CERT), rejectUnauthorized: true };
}

export const os = new Client(options);
export const inventoryIndex = process.env.SNMP_INVENTORY_INDEX || 'nms-device-inventory';
export const metricsIndex = process.env.SNMP_METRICS_INDEX || 'nms-poll-metrics';
export const mibIndex = process.env.SNMP_MIB_INDEX || 'nms-mib-registry';
export const profileIndex = process.env.SNMP_PROFILE_INDEX || 'nms-vendor-profiles';
export const organizationIndex = process.env.SNMP_ORGANIZATION_INDEX || 'nms-organizations';
export const branchIndex = process.env.SNMP_BRANCH_INDEX || 'nms-branches';
export const targetIndex = process.env.SNMP_DEVICE_TARGET_INDEX || 'nms-device-targets';
export const userIndex = process.env.SNMP_USER_INDEX || 'nms-users';
export const trapIndex = process.env.SNMP_TRAP_INDEX || 'nms-trap-events';
export const rawObservationIndex = process.env.SNMP_RAW_OBSERVATIONS_INDEX || 'nms-snmp-observations';
