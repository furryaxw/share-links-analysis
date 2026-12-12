// src/parsers/kugou.ts

import {Context, Logger, Session} from 'koishi';
import {Link, ParsedInfo, PluginConfig} from '../types';
import {escapeHtml, expandShortLink} from '../utils';
import {HostSpec, registerHostSpec, scanPlatformUrls, toURL} from '../domains';

export const name = "kugou";

export function getFileCacheKey(url: string, songHash?: string): string | null {
    try {
        const u = new URL(url);
        const filename = u.pathname.split('/').filter(Boolean).pop() || 'audio';
        return songHash ? `kugou:${songHash}:${filename}` : `kugou:${filename}`;
    } catch {
        return songHash ? `kugou:${songHash}` : null;
    }
}

function createKugouAudioFile(songHash: string, url: string): { type: 'audio', url: string, cacheKey?: string } {
    const cacheKey = getFileCacheKey(url, songHash);
    return cacheKey ? {type: 'audio', url, cacheKey} : {type: 'audio', url};
}

// 本平台的域名等效关系
// 短链挂在 kugou.com 的子域上（t1.kugou.com、k.kugou.com 这类），所以这里只登记主域
const hostSpec: HostSpec = {
    platform: name,
    canonical: 'kugou.com',
    subdomains: 'any',
};

/** 由 core.init() 在插件启动时调用，把本平台的域名表登记进等效层 */
export async function init() {
    registerHostSpec(hostSpec);
}

/** 短链子域：路径本身就是分享码（t1..t9 / k），子域大小写由 URL 解析器归一，这里再兜一层 */
function isShortSub(sub: string): boolean {
    const lower = (sub || '').toLowerCase();
    return lower === 'k' || /^t\d+$/.test(lower);
}

/** 只有这两类页面值得抓 HTML 找 hash */
const PAGE_PATH = /^\/(?:mixsong|share)\/[a-zA-Z0-9_]+\.html$/i;
const HASH_IN_TEXT = /\bhash=([a-fA-F0-9]{32})\b/i;
const HASH_IN_HTML = [/"hash":"([a-fA-F0-9]{32})"/i, /hash=([a-fA-F0-9]{32})/i];

function songLink(hash: string): Link {
    return {platform: name, type: 'song', id: hash, url: `https://www.kugou.com/song/#hash=${hash}`};
}

/** 抓页面（share 页要先跟随一次 mixsong）再从 HTML 里抽出 32 位 hash */
async function fetchHashFromPage(
    ctx: Context,
    config: PluginConfig,
    logger: Logger,
    proxy: string | undefined,
    pageUrl: string
): Promise<string | null> {
    const reqOptions: any = {headers: {'User-Agent': config.userAgent}};
    if (proxy) reqOptions.proxyAgent = proxy;

    try {
        let currentUrl = pageUrl;
        let html: any = await ctx.http.get(currentUrl, reqOptions);

        // 兼容 share 页面：它自身的 DOM 可能不含目标数据，需要二次拉取 mixsong
        if (currentUrl.includes('/share/')) {
            const mixsongMatch = String(html).match(/https?:\/\/(?:www\.)?kugou\.com\/mixsong\/\w+\.html/i);
            if (mixsongMatch) {
                currentUrl = mixsongMatch[0];
                html = await ctx.http.get(currentUrl, reqOptions);
            }
        }

        const text = String(html);
        for (const pattern of HASH_IN_HTML) {
            const match = pattern.exec(text);
            if (match) return match[1];
        }
    } catch (e: any) {
        logger.warn(`提取酷狗页面 Hash 失败: ${pageUrl} | ${e?.message || e}`);
    }
    return null;
}

/** 把一条已确认属于本平台的链接还原成 song|hash；还原不出来返回 null */
async function toSongLink(
    ctx: Context,
    config: PluginConfig,
    logger: Logger,
    proxy: string | undefined,
    rawUrl: string
): Promise<Link | null> {
    const url = toURL(rawUrl);
    if (!url) return null;

    // 1. 链接里明文带 hash
    const inline = HASH_IN_TEXT.exec(`${url.search}${url.hash}`);
    if (inline) return songLink(inline[1]);

    // 2. mixsong / share 页面：hash 只存在于页面 HTML 里
    if (!PAGE_PATH.test(url.pathname.replace(/\/+$/, ''))) return null;
    const pageHash = await fetchHashFromPage(ctx, config, logger, proxy, url.toString());
    return pageHash ? songLink(pageHash) : null;
}

/**
 * 在文本中匹配酷狗音乐链接
 *
 * 短链的码是一次性分享码，绝不能进 id/缓存键；所以和 B 站一样在这一层就把短链
 * 还原成 32 位 hash（展不开就抓页面），还原不出来就不产出 Link。
 */
export async function match(content: string, ctx: Context, config: PluginConfig): Promise<Link[]> {
    const results: Link[] = [];
    const seen = new Set<string>();

    const logger = ctx.logger(`share-links-analysis:${name}`);
    const proxy = config.proxy_settings[name] ? config.proxy : undefined;

    for (const {resolution, url} of scanPlatformUrls(content, name)) {
        let targetUrl = url.toString();

        // 短链子域：先展开，再按长链规则还原
        if (isShortSub(resolution.sub)) {
            targetUrl = await expandShortLink(ctx, targetUrl, config, logger, proxy);
        }

        const link = await toSongLink(ctx, config, logger, proxy, targetUrl);
        if (!link) {
            logger.debug(`未能还原出酷狗歌曲 Hash，跳过该链接: ${url}`);
            continue;
        }

        const key = `${link.type}:${link.id}`;
        if (!seen.has(key)) {
            seen.add(key);
            results.push(link);
        }
    }
    return results;
}

export async function process(
    ctx: Context,
    config: PluginConfig,
    link: Link,
    session: Session
): Promise<ParsedInfo | null> {
    const logger = ctx.logger(`share-links-analysis:${name}`);
    const song_hash = link.id.toLowerCase();

    try {
        logger.debug(`正在请求酷狗音乐解析: ${song_hash}`);

        const url = "http://m.kugou.com/app/i/getSongInfo.php";
        const params = {
            cmd: "playInfo",
            hash: song_hash
        };

        const headers = {
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15",
            "Accept": "application/json, text/plain, */*",
            "Referer": "http://m.kugou.com/"
        };

        const reqOptions: any = {headers, params, responseType: 'text'};
        if (config.proxy_settings[name] && config.proxy) {
            reqOptions.proxyAgent = config.proxy;
        }

        // 拿到原始文本数据
        const rawResponse = await ctx.http.get(url, reqOptions);

        let data;
        try {
            // 手动强转 JSON
            data = typeof rawResponse === 'string' ? JSON.parse(rawResponse) : rawResponse;
        } catch (e) {
            // 打印截断的前 200 个字符。如果是被云盾拦截，这里会原形毕露显示 HTML
            logger.debug(`酷狗接口原始返回: ${typeof rawResponse === 'string' ? rawResponse.substring(0, 200) : '非文本数据'}...`);
            throw new Error("接口返回的不是合法 JSON，极有可能当前服务器 IP 已被酷狗云盾拦截，请检查控制台 Debug 日志。");
        }

        // 检查业务错误码
        if (data?.errcode !== 0) {
            throw new Error(`接口拒绝: ${data?.error || JSON.stringify(data)}`);
        }

        let coverUrl = data.album_img || data.imgUrl || "";
        // 处理封面分辨率占位符
        if (coverUrl.includes("{size}")) {
            coverUrl = coverUrl.replace("{size}", "512");
        }

        const audioUrl = data.url || "";
        const title = data.songName || "未知歌曲";
        const author = data.author_name || data.singerName || "未知歌手";

        return {
            platform: name,
            title: title,
            authorName: author,
            mainbody: escapeHtml(`歌手: ${author}`),
            coverUrl: coverUrl,
            sourceUrl: link.url,
            stats: "",
            files: audioUrl ? [createKugouAudioFile(song_hash, audioUrl)] : []
        };

    } catch (error: any) {
        logger.error(`酷狗解析异常: ${error.message}`);
        return null;
    }
}
