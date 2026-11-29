import { isIP } from 'node:net';

export type AuthMode = 'enabled' | 'disabled';
export type IpNetwork = { version: 4 | 6; address: bigint; prefix: number };
export type DirectAccessConfig = {
  businessPublicId: string;
  branchPublicId: string;
  edgeNodeId: string;
  networks: IpNetwork[];
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseIpv4(address: string): bigint | null {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return octets.reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

function parseIpv6(address: string): bigint | null {
  let input = address.toLowerCase();
  if (input.includes('.')) {
    const splitAt = input.lastIndexOf(':');
    const ipv4 = parseIpv4(input.slice(splitAt + 1));
    if (splitAt < 0 || ipv4 === null) return null;
    const high = Number((ipv4 >> 16n) & 0xffffn).toString(16);
    const low = Number(ipv4 & 0xffffn).toString(16);
    input = `${input.slice(0, splitAt)}:${high}:${low}`;
  }

  const halves = input.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const words = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (words.length !== 8 || words.some((word) => !/^[0-9a-f]{1,4}$/.test(word))) return null;
  return words.reduce((value, word) => (value << 16n) | BigInt(`0x${word}`), 0n);
}

function parseAddress(address: string): { version: 4 | 6; value: bigint } | null {
  const version = isIP(address);
  if (version === 4) {
    const value = parseIpv4(address);
    return value === null ? null : { version: 4, value };
  }
  if (version !== 6) return null;

  const mapped = address.toLowerCase().match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) {
    const value = parseIpv4(mapped[1]);
    return value === null ? null : { version: 4, value };
  }
  const value = parseIpv6(address);
  return value === null ? null : { version: 6, value };
}

function isPrivateNetwork(version: 4 | 6, address: bigint, prefix: number): boolean {
  if (version === 4) {
    const first = Number((address >> 24n) & 0xffn);
    const second = Number((address >> 16n) & 0xffn);
    return (
      (first === 10 && prefix >= 8) ||
      (first === 172 && second >= 16 && second <= 31 && prefix >= 12) ||
      (first === 192 && second === 168 && prefix >= 16)
    );
  }
  const firstWord = Number(address >> 112n);
  return (firstWord & 0xfe00) === 0xfc00 && prefix >= 7;
}

export function parseOpenLanCidrs(value: string | undefined): IpNetwork[] {
  const entries = (value || '').split(',').map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error('OPEN_LAN_CIDRS harus berisi jaringan privat yang diizinkan.');
  }

  return entries.map((entry) => {
    const [rawAddress, rawPrefix, ...extra] = entry.split('/');
    const parsed = parseAddress(rawAddress);
    if (!parsed || extra.length > 0) throw new Error(`OPEN_LAN_CIDRS berisi jaringan yang tidak valid: ${entry}`);
    const maxPrefix = parsed.version === 4 ? 32 : 128;
    const prefix = rawPrefix === undefined ? maxPrefix : Number(rawPrefix);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
      throw new Error(`OPEN_LAN_CIDRS berisi prefix yang tidak valid: ${entry}`);
    }

    const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(maxPrefix - prefix);
    const networkAddress = parsed.value & mask;
    if (!isPrivateNetwork(parsed.version, networkAddress, prefix)) {
      throw new Error(`OPEN_LAN_CIDRS hanya boleh berisi jaringan privat LAN/VPN: ${entry}`);
    }
    return { version: parsed.version, address: networkAddress, prefix };
  });
}

export function isAddressAllowed(address: string | undefined, networks: IpNetwork[]): boolean {
  if (!address) return false;
  const parsed = parseAddress(address);
  if (!parsed) return false;
  return networks.some((network) => {
    if (network.version !== parsed.version) return false;
    const bits = network.version === 4 ? 32 : 128;
    const mask = network.prefix === 0 ? 0n : ((1n << BigInt(network.prefix)) - 1n) << BigInt(bits - network.prefix);
    return (parsed.value & mask) === network.address;
  });
}

export function isUuid(value: string | undefined): boolean {
  return Boolean(value && UUID_PATTERN.test(value));
}

export function getAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = (env.AUTH_MODE || 'enabled').trim().toLowerCase();
  if (mode !== 'enabled' && mode !== 'disabled') {
    throw new Error('AUTH_MODE harus bernilai enabled atau disabled.');
  }
  if (mode === 'enabled') return 'enabled';

  if ((env.APP_ACCESS_MODE || '').trim().toUpperCase() !== 'OPEN_LAN') {
    throw new Error('AUTH_MODE=disabled hanya boleh digunakan bersama APP_ACCESS_MODE=OPEN_LAN.');
  }
  if (env.VERCEL === '1') {
    throw new Error('AUTH_MODE=disabled tidak diizinkan pada Vercel publik; aktifkan hanya pada Edge Server privat.');
  }
  parseOpenLanCidrs(env.OPEN_LAN_CIDRS);
  if (!isUuid(env.BUSINESS_ID) || !isUuid(env.BRANCH_ID) || !isUuid(env.EDGE_NODE_ID)) {
    throw new Error('BUSINESS_ID, BRANCH_ID, dan EDGE_NODE_ID harus berupa UUID pada mode OPEN_LAN.');
  }
  if (!env.EDGE_SYNC_SECRET || env.EDGE_SYNC_SECRET.trim().length < 32) {
    throw new Error('EDGE_SYNC_SECRET minimal 32 karakter wajib dikonfigurasi untuk sinkronisasi Edge–Cloud.');
  }
  return 'disabled';
}

export function getDirectAccessConfig(env: NodeJS.ProcessEnv = process.env): DirectAccessConfig | null {
  if (getAuthMode(env) !== 'disabled') return null;
  return {
    businessPublicId: env.BUSINESS_ID!.trim().toLowerCase(),
    branchPublicId: env.BRANCH_ID!.trim().toLowerCase(),
    edgeNodeId: env.EDGE_NODE_ID!.trim().toLowerCase(),
    networks: parseOpenLanCidrs(env.OPEN_LAN_CIDRS),
  };
}

