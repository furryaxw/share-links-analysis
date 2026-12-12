// src/domains.ts

// 平台域名等效层。

/** 子域政策：'any' 任意级；数字表示最多几级；数组为白名单（按单级标签精确匹配） */
export type SubdomainPolicy = 'any' | number | readonly string[];

export interface HostSpec {
    /** 与 parser 导出的 name 一致 */
    platform: string;
    /** 主域：构造 canonical 长链时使用 */
    canonical: string;
    /** 平级等效域：与 canonical 完全等价（如 x.com ⇔ twitter.com） */
    aliases?: readonly string[];
    /** 允许的子域；缺省表示只认 canonical / aliases 本身 */
    subdomains?: SubdomainPolicy;
    /** 独立短链域：命中后交由各自的短链展开逻辑 */
    short?: readonly string[];
}

/**
 * 平台域名表：空表起步，由各 parser 在模块初始化时调用 registerHostSpec() 自己注册。
 * 这里不做任何预定义——域名属于哪个平台，只有该平台自己的 parser 说了算。
 */
const HOST_SPECS: HostSpec[] = [];

/** 本表已认领的 host → 平台，用于防止两个平台抢同一个域名 */
function claimedHosts(spec: HostSpec): string[] {
    return [spec.canonical, ...(spec.aliases ?? []), ...(spec.short ?? [])].map(normalizeHost).filter(Boolean);
}

/**
 * 注册（或覆盖）一个平台的域名等效关系。
 *
 * 用法：在 parser 模块顶层调用一次即可，例如
 *   registerHostSpec({platform: name, canonical: 'bilibili.com', short: ['b23.tv']});
 *
 * 同一平台重复注册时后者覆盖前者；不同平台认领同一个域名会直接抛错，
 * 因为那意味着 match() 的路由归属是二义的。
 */
export function registerHostSpec(spec: HostSpec): void {
    const mine = new Set(claimedHosts(spec));
    for (const other of HOST_SPECS) {
        if (other.platform === spec.platform) continue;
        const conflict = claimedHosts(other).find(host => mine.has(host));
        if (conflict) {
            throw new Error(`域名 ${conflict} 同时被 ${other.platform} 与 ${spec.platform} 认领`);
        }
    }
    const index = HOST_SPECS.findIndex(item => item.platform === spec.platform);
    if (index >= 0) HOST_SPECS.splice(index, 1, spec);
    else HOST_SPECS.push(spec);
}

/** 多段后缀：判断可注册域时需要多看一段 */
const MULTI_LABEL_SUFFIXES = new Set([
    'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
    'co.uk', 'org.uk', 'ac.uk',
    'co.jp', 'ne.jp', 'or.jp',
    'co.kr', 'com.tw', 'com.hk', 'com.sg', 'com.au', 'com.br', 'com.mx', 'com.tr',
]);

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

export type HostKind = 'canonical' | 'alias' | 'sub' | 'short';

export interface HostResolution {
    platform: string;
    /** 归一后的实际 host（小写、无端口、无末尾点、IDN 已转 punycode） */
    host: string;
    /** host 的可注册域 */
    base: string;
    /** 该 host 等效到的长链域 */
    canonicalHost: string;
    /** 子域部分（无子域时为空串）；short 恒为空串 */
    sub: string;
    kind: HostKind;
    spec: HostSpec;
}

export interface UrlCandidate {
    /** 消息里命中的原始片段 */
    raw: string;
    url: URL;
    host: string;
    base: string;
    /** 未登记的平台为 null */
    resolution: HostResolution | null;
}

/** 归一 host：去协议、去路径、去端口、去末尾点，IDN 交给 URL 处理 */
export function normalizeHost(raw: string): string {
    let host = String(raw || '').trim().toLowerCase();
    if (!host) return '';
    host = host.replace(SCHEME, '');
    host = host.split(/[/?#]/, 1)[0];
    host = host.replace(/:\d+$/, '');
    host = host.replace(/\.+$/, '');
    try {
        host = new URL(`http://${host}`).hostname;
    } catch {
        // 非法 host 保留原样，交给调用方判空
    }
    return host;
}

/** 可注册域（简易 PSL：内置多段后缀表，不引依赖） */
export function getRegistrableDomain(rawHost: string): string {
    const labels = normalizeHost(rawHost).split('.').filter(Boolean);
    if (labels.length <= 2) return labels.join('.');
    const lastTwo = labels.slice(-2).join('.');
    const size = MULTI_LABEL_SUFFIXES.has(lastTwo) ? 3 : 2;
    return labels.slice(-size).join('.');
}

function matchSubdomainPolicy(sub: string, policy?: SubdomainPolicy): boolean {
    if (!sub) return true;
    if (!policy) return false;
    if (policy === 'any') return true;
    const labels = sub.split('.');
    if (typeof policy === 'number') return labels.length <= policy;
    return labels.length === 1 && policy.includes(sub);
}

function makeResolution(spec: HostSpec, host: string, base: string, canonicalHost: string, sub: string, kind: HostKind): HostResolution {
    return {platform: spec.platform, spec, host, base, canonicalHost, sub, kind};
}

/**
 * 把 host 解析成“哪个平台的哪种域”。
 * 尾部锚定：music.163.com.attacker.cn 这类后缀伪装不会命中（host 必须整串等于或真正挂在主域下）。
 */
export function resolveHost(rawHost: string): HostResolution | null {
    const host = normalizeHost(rawHost);
    if (!host || !host.includes('.')) return null;
    const base = getRegistrableDomain(host);

    for (const spec of HOST_SPECS) {
        // 短链域：独立可注册域，其子域同样按短链处理
        if (spec.short && spec.short.some(item => item === host || item === base)) {
            return makeResolution(spec, host, base, spec.canonical, '', 'short');
        }
        if (host === spec.canonical) {
            return makeResolution(spec, host, base, spec.canonical, '', 'canonical');
        }
        if (spec.aliases?.includes(host)) {
            return makeResolution(spec, host, base, spec.canonical, '', 'alias');
        }
        for (const candidate of [spec.canonical, ...(spec.aliases ?? [])]) {
            if (!host.endsWith(`.${candidate}`)) continue;
            const sub = host.slice(0, -(candidate.length + 1));
            if (matchSubdomainPolicy(sub, spec.subdomains)) {
                return makeResolution(spec, host, base, candidate, sub, 'sub');
            }
        }
    }
    return null;
}

/** 供后续把 Cookie 域名映射改为从本表派生 */
export function getHostSpec(platform: string): HostSpec | undefined {
    return HOST_SPECS.find(spec => spec.platform === platform);
}

export function listHostSpecs(): readonly HostSpec[] {
    return HOST_SPECS;
}

/** 补全协议并解析成 URL；解析失败返回 null */
export function toURL(raw: string): URL | null {
    const text = String(raw || '').replace(/&amp;/g, '&').trim();
    if (!text) return null;
    try {
        return new URL(SCHEME.test(text) ? text : `https://${text}`);
    } catch {
        return null;
    }
}

/**
 * HTML 实体形式的终止符。
 *
 * 分享卡片会把整段 JSON 转义成 HTML 实体再塞进正文，于是真正的边界写作 `&quot;` 而不是 `"`：
 *   …&quot;jumpUrl&quot;:&quot;https://bili2233.cn/xxxxxxx&quot;,&quot;preview&quot;:&quot;https://…
 * 上面的链接本身是好的，但它后面那串卡片正文没有任何 STOP_CHARS，会被一路吞进 URL，
 * 短链码于是变成 `xxxxxxx&quot;,&quot;preview…`，拿去请求只能得到 B 站侧 404。
 *
 * 所以把「实体形式的引号 / 尖括号」当作终止符写进扫描正则——被吞掉的是链接后面的正文，
 * 不是链接自己。用终止符而不是事后裁剪，才能让同一段转义正文里的多条 URL 各自成匹配。
 * `&amp;` 故意不列入：它在查询串里是合法的 `&`（`?a=1&amp;b=2`），只有 `&amp;quot;`
 * 这种被转义过的引号才算边界；尾部 `(?![a-zA-Z0-9])` 放过 `&quotient=1` 之类参数名。
 */
const ENTITY_STOP = `&(?:amp;)?(?:quot|apos|lt|gt|nbsp|#0*3[49]|#[xX]0*2[27])(?:;|(?![a-zA-Z0-9]))`;

// 候选 URL 的终止字符：空白、引号、尖括号、反引号，以及所有非 ASCII 字符（中文、日文、emoji、中文标点）
// 链接后面经常紧跟中文说明文字（如“…/abc123链接分享”），这里必须在那里截断，否则 ID 会被污染
const STOP_CHARS = `\\s"'<>\`\\u0080-\\uffff`;
const SCHEME_URL = new RegExp(`https?:\\/\\/(?:(?!${ENTITY_STOP})[^${STOP_CHARS}])+`, 'gi');
const HOST_LABEL = `[a-z0-9](?:[a-z0-9-]*[a-z0-9])?`;
const BARE_URL = new RegExp(
    `(?<![\\w.@/:-])(?:${HOST_LABEL}\\.)+[a-z]{2,}(?::\\d{1,5})?(?:[/?#](?:(?!${ENTITY_STOP})[^${STOP_CHARS}])*)?`,
    'gi',
);

/** 去掉句末标点与括号闭合符（链接后面常紧跟中文标点） */
function trimTail(raw: string): string {
    return raw
        .replace(/[.,;:!?'"\])}>]+$/, '')
        .replace(/[，。；：！？、）】」』》〕]+$/u, '');
}

/**
 * 扫出消息里所有像 URL 的片段（含无协议写法），并对 host 做等效判定。
 * 未登记平台的候选会保留在结果里，resolution 为 null。
 */
export function scanUrls(content: string): UrlCandidate[] {
    const text = String(content || '');
    const results: UrlCandidate[] = [];
    const seen = new Set<string>();

    const push = (raw: string) => {
        const trimmed = trimTail(raw);
        const url = toURL(trimmed);
        if (!url) return;
        const host = normalizeHost(url.hostname);
        if (!host || !host.includes('.') || IPV4.test(host)) return;
        const key = `${host}${url.pathname}${url.search}`;
        if (seen.has(key)) return;
        seen.add(key);
        results.push({raw: trimmed, url, host, base: getRegistrableDomain(host), resolution: resolveHost(host)});
    };

    // 1. 带协议的链接
    const spans: Array<[number, number]> = [];
    SCHEME_URL.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SCHEME_URL.exec(text)) !== null) {
        push(m[0]);
        spans.push([m.index, m.index + m[0].length]);
    }

    // 2. 无协议的裸域；先把带协议片段抹成空格，避免同一段重复命中
    let masked = '';
    let cursor = 0;
    for (const [start, end] of spans) {
        masked += text.slice(cursor, start) + ' '.repeat(end - start);
        cursor = end;
    }
    masked += text.slice(cursor);

    BARE_URL.lastIndex = 0;
    while ((m = BARE_URL.exec(masked)) !== null) push(m[0]);

    return results;
}

/** 只保留命中指定平台的候选，且 resolution 非空 */
export function scanPlatformUrls(content: string, platform: string): Array<UrlCandidate & { resolution: HostResolution }> {
    return scanUrls(content).filter(
        (item): item is UrlCandidate & { resolution: HostResolution } =>
            !!item.resolution && item.resolution.platform === platform,
    );
}
