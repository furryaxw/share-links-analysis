// src/parsers/youtube.ts

import {Context, Session} from 'koishi';
import {Link, ParsedInfo, PluginConfig} from '../types';
import {escapeHtml, getParamCI, numeral} from '../utils';
import {HostSpec, registerHostSpec, scanPlatformUrls} from '../domains';

export const name = "youtube";

function extractYoutubeItag(url: string): string {
    try {
        const outer = new URL(url);
        const nested = outer.searchParams.get('video_url');
        const target = nested ? new URL(nested) : outer;
        return target.searchParams.get('itag') || 'unknown';
    } catch {
        return 'unknown';
    }
}

export function getFileCacheKey(url: string, linkId?: string): string | null {
    if (!linkId) return null;
    return `youtube:${linkId}:itag:${extractYoutubeItag(url)}`;
}

// 本平台的域名等效关系
// 分享出来的有 www.youtube.com、m.youtube.com，短链是 youtu.be（路径本身就是视频 ID）
const hostSpec: HostSpec = {
    platform: name,
    canonical: 'youtube.com',
    subdomains: ['www', 'm'],
    short: ['youtu.be'],
};

/** 由 core.init() 在插件启动时调用，把本平台的域名表登记进等效层 */
export async function init() {
    registerHostSpec(hostSpec);
}

const VIDEO_ID = /^[\w-]{11}$/;

function videoLink(id: string, type: 'video' | 'shorts'): Link {
    return {platform: name, type, id, url: `https://www.youtube.com/watch?v=${id}`};
}

/** 长链只从路径里取 ID：/watch?v=、/shorts/、/embed/、/v/ */
function parseYoutubeLink(url: URL): Link | null {
    const segments = url.pathname.split('/').filter(Boolean);
    // 路径关键字按旧版语义大小写不敏感；视频 ID 本身区分大小写，不能跟着小写化
    const head = segments[0]?.toLowerCase();

    if (head === 'watch') {
        const id = getParamCI(url.searchParams, 'v');
        return id && VIDEO_ID.test(id) ? videoLink(id, 'video') : null;
    }
    if (head === 'shorts' && segments[1] && VIDEO_ID.test(segments[1])) {
        return videoLink(segments[1], 'shorts');
    }
    if ((head === 'v' || head === 'embed') && segments[1] && VIDEO_ID.test(segments[1])) {
        return videoLink(segments[1], 'video');
    }
    return null;
}

/**
 * 在文本中匹配 YouTube 链接
 *
 * youtu.be 的短链把 ID 放在路径上，不需要发请求展开。
 */
export async function match(content: string, ctx: Context, config: PluginConfig): Promise<Link[]> {
    const results: Link[] = [];
    const seen = new Set<string>();

    for (const {resolution, url} of scanPlatformUrls(content, name)) {
        let link: Link | null;

        if (resolution.kind === 'short') {
            const id = url.pathname.split('/').filter(Boolean)[0];
            link = id && VIDEO_ID.test(id) ? videoLink(id, 'video') : null;
        } else {
            link = parseYoutubeLink(url);
        }

        if (!link || seen.has(link.id)) continue;
        seen.add(link.id);
        results.push(link);
    }

    return results;
}

export async function process(
    ctx: Context,
    config: PluginConfig & { youtube_ApiUrl?: string },
    link: Link,
    session: Session
): Promise<ParsedInfo | null> {
    const logger = ctx.logger(`share-links-analysis:${name}`);
    const videoUrl = link.url;

    const apiUrl = config.youtube_ApiUrl || 'http://127.0.0.1:12001';

    try {
        logger.debug(`正在请求解析: ${link.id}`);

        // 发送 POST 请求给 Python 服务
        const response = await ctx.http.post(`${apiUrl}/api/parse`, {
            url: videoUrl,
            clarity_priority: config.Video_ClarityPriority,
            max_size: config.Max_size
        }, {
            timeout: 30000
        });

        if (!response || !response.success) {
            throw new Error("Python 服务端返回异常结构");
        }

        const views = response.views ? numeral(response.views, config) : '未知';
        const likes = response.likes ? numeral(response.likes, config) : '未知';
        const comments = response.comments ? numeral(response.comments, config) : '未知';

        logger.debug(`[解析成功] 拿到视频直链: ${response.direct_url.substring(0, 50)}...`);

        return {
            platform: name,
            title: response.title,
            authorName: response.author,
            mainbody: escapeHtml(response.description),
            coverUrl: response.cover,
            files: [{
                type: 'video',
                url: response.direct_url,
                cacheKey: getFileCacheKey(response.direct_url, link.id) || undefined
            }],
            sourceUrl: videoUrl,
            stats: `观看: ${views} | 点赞: ${likes} | 评论: ${comments}`,
        };

    } catch (error: any) {
        // 判断是否是根本连不上 Python 服务的网络错误
        const isNetworkError = error.message.includes('fetch failed') || error.message.includes('ECONNREFUSED');

        if (isNetworkError) {
            logger.error(`无法连接到 Python 解析服务。请确认是否已部署后端。`);
            await session.send('YouTube 解析失败：无法连接到解析后端。');
        } else {
            // Python 服务内部抛出的业务错误 (如找不到直链、代理失效等)
            const detail = error.response?.data?.detail || error.message;
            logger.error(`Python 后端解析异常: ${detail}`);
        }
        return null;
    }
}
