// src/parsers/netease.ts

import {Context, Session} from 'koishi';
import {Link, ParsedInfo, PluginConfig} from '../types';
import {escapeHtml, expandShortLink, getParamCI, numeral} from '../utils';
import {HostSpec, registerHostSpec, scanPlatformUrls, toURL} from '../domains';

export const name = "netease";

export function getFileCacheKey(url: string, songId?: string): string | null {
    try {
        const u = new URL(url);
        const segments = u.pathname.split('/').filter(Boolean);
        const filename = segments[segments.length - 1] || 'audio';
        return songId ? `netease:${songId}:${filename}` : `netease:${filename}`;
    } catch {
        return songId ? `netease:${songId}` : null;
    }
}

function createNeteaseAudioFile(songId: string, url: string): { type: 'audio', url: string, cacheKey?: string } {
    const cacheKey = getFileCacheKey(url, songId);
    return cacheKey ? {type: 'audio', url, cacheKey} : {type: 'audio', url};
}

// 本平台的域名等效关系
// 分享出来的链接有 y.music.163.com、3.music.163.com 等各种子域，短链在 163cn.tv 上
const hostSpec: HostSpec = {
    platform: name,
    canonical: 'music.163.com',
    subdomains: 'any',
    short: ['163cn.tv'],
};

/** 由 core.init() 在插件启动时调用，把本平台的域名表登记进等效层 */
export async function init() {
    registerHostSpec(hostSpec);
}

/**
 * 网易云的歌曲页有 /song?id=… 与 /#/song?id=… 两种写法，把两者归一成“路由 + 查询”。
 */
function routeAndQuery(url: URL): { route: string; query: URLSearchParams } {
    const source = url.hash.length > 1 ? url.hash.slice(1) : `${url.pathname}${url.search}`;
    const cut = source.indexOf('?');
    const route = (cut >= 0 ? source.slice(0, cut) : source).replace(/\/+$/, '') || '/';
    return {route, query: new URLSearchParams(cut >= 0 ? source.slice(cut + 1) : '')};
}

const routeRules = [
    // 单曲：/song、/m/song，以及外链试听 /song/media/outer/url
    {pattern: /^\/(?:m\/)?song(?:\/media\/outer\/url)?$/i, type: 'song'},
    // 电台节目：/program
    {pattern: /^\/(?:m\/)?program$/i, type: 'program'},
];

function canonicalUrl(type: string, id: string): string {
    return type === 'program'
        ? `https://music.163.com/program?id=${id}`
        : `https://music.163.com/song?id=${id}`;
}

/** 从一条已确认属于本平台的链接里取出 ID，取不到返回 null */
function parseNeteaseLink(url: URL): Link | null {
    const {route, query} = routeAndQuery(url);
    const id = getParamCI(query, 'id');
    if (!id || !/^\d+$/.test(id)) return null;
    for (const rule of routeRules) {
        if (rule.pattern.test(route)) {
            return {platform: name, type: rule.type, id, url: canonicalUrl(rule.type, id)};
        }
    }
    return null;
}

/**
 * 在文本中匹配网易云音乐链接
 *
 * 短链的码是一次性分享码，绝不能进 id/缓存键，所以短链必须在 match 里展开成歌曲 ID
 * 后才产出 Link；展不开就不产出。
 */
export async function match(content: string, ctx: Context, config: PluginConfig): Promise<Link[]> {
    const results: Link[] = [];
    const seen = new Set<string>();

    const logger = ctx.logger(`share-links-analysis:${name}`);
    const proxy = config.proxy_settings[name] ? config.proxy : undefined;

    for (const {resolution, url} of scanPlatformUrls(content, name)) {
        let link: Link | null;

        if (resolution.kind === 'short') {
            const finalUrl = await expandShortLink(ctx, url.toString(), config, logger, proxy);
            const target = toURL(finalUrl);
            link = target ? parseNeteaseLink(target) : null;
            if (!link) {
                logger.warn(`短链展开失败，无法确定歌曲 ID，跳过该链接: ${url}`);
                continue;
            }
        } else {
            link = parseNeteaseLink(url);
            if (!link) continue;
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

    const songId = link.id;
    const apiUrl = (config.netease_apiUrl || 'http://127.0.0.1:3000').replace(/\/$/, '');

    // 预先声明返回所需的字段变量
    let targetSongId = songId;
    let title = '未知标题';
    let authorName = '未知作者';
    let coverUrl = '';
    let mainbody = '';
    let sourceUrl = link.url;
    let statsString = '统计信息获取失败';

    try {
        logger.debug(`正在请求网易云音乐解析: ${songId}, ${link.type}`);

        if (link.type === 'program') {
            // ========================
            // 1. 电台节目 (Program) 逻辑
            // ========================
            const progRes = await ctx.http.get(`${apiUrl}/dj/program/detail?id=${songId}`, {
                headers: {'User-Agent': config.userAgent}
            }).catch(e => {
                logger.warn(`获取电台节目失败: ${e.message}`);
                return null;
            });

            if (progRes && progRes.program && progRes.program.mainSong) {
                const prog = progRes.program;

                if (!prog.name) {
                    throw new Error("API返回了空数据（该电台节目可能已被下架或屏蔽）");
                }

                targetSongId = prog.mainSong.id.toString();
                title = prog.name;
                authorName = prog.dj?.nickname || '未知主播';
                console.log(prog)
                coverUrl = prog.coverUrl || prog.blurCoverUrl || '';
                const publishTime = prog.createTime ? new Date(prog.createTime).toLocaleDateString() : '未知';

                // 拼接所属电台名称、发布时间和节目描述
                const radioName = prog.radio?.name ? `所属电台: ${prog.radio.name}\n` : '';
                mainbody = escapeHtml(`${radioName}发布时间: ${publishTime}\n${prog.description || ''}`);

                sourceUrl = `https://music.163.com/program?id=${songId}`;
                statsString = `点赞: ${numeral(prog.likedCount || 0, config)} | 评论: ${numeral(prog.commentCount || 0, config)} | 分享: ${numeral(prog.shareCount || 0, config)}`;
            } else {
                throw new Error("获取电台节目详情失败");
            }

        } else {
            // ========================
            // 2. 普通单曲 (Song) 逻辑
            // ========================
            const [detailRes, commentRes] = await Promise.all([
                ctx.http.get(`${apiUrl}/song/detail?ids=${songId}`, {
                    headers: {'User-Agent': config.userAgent}
                }).catch(e => null),
                ctx.http.get(`${apiUrl}/comment/info/list?type=0&ids=${songId}`, {
                    headers: {'User-Agent': config.userAgent}
                }).catch(e => null)
            ]);

            if (!detailRes || detailRes.code !== 200 || !detailRes.songs || detailRes.songs.length === 0) {
                throw new Error("获取歌曲详情失败");
            }

            const songData = detailRes.songs[0];

            if (!songData.name) {
                throw new Error("API返回了空数据（该歌曲可能因版权限制已被下架）");
            }

            title = songData.name;
            authorName = songData.ar?.map((a: any) => a.name).join(' / ') || '未知歌手';
            coverUrl = songData.al?.picUrl || '';

            const albumName = songData.al?.name || '未知专辑';
            const publishTime = songData.publishTime ? new Date(songData.publishTime).toLocaleDateString() : '未知';
            mainbody = escapeHtml(`所属专辑: ${albumName}\n发行时间: ${publishTime}`);

            sourceUrl = `https://music.163.com/song?id=${songId}`;

            if (commentRes && commentRes.code === 200 && commentRes.data && commentRes.data.length > 0) {
                const statData = commentRes.data[0];
                const liked = numeral(statData.likedCount || 0, config);
                const comment = numeral(statData.commentCount || 0, config);
                const share = numeral(statData.shareCount || 0, config);
                statsString = `点赞: ${liked} | 评论: ${comment} | 分享: ${share}`;
            }
        }

        // ========================
        // 3. 统一获取音频直链
        // ========================
        const urlRes = await ctx.http.get(`${apiUrl}/song/url/v1?id=${targetSongId}&level=exhigh`, {
            headers: {'User-Agent': config.userAgent}
        }).catch(e => {
            logger.warn(`获取直链失败: ${e.message}`);
            return null;
        });

        let audioUrl = '';
        if (urlRes && urlRes.code === 200 && urlRes.data && urlRes.data.length > 0) {
            audioUrl = urlRes.data[0].url;
        }

        if (!audioUrl) {
            logger.warn(`未能获取到网易云音乐 ${targetSongId} 的音频直链（可能需要 VIP 或接口失效）`);
        }

        return {
            platform: name,
            title: title,
            authorName: authorName,
            mainbody: mainbody,
            coverUrl: coverUrl,
            files: audioUrl ? [createNeteaseAudioFile(targetSongId, audioUrl)] : [],
            sourceUrl: sourceUrl,
            stats: statsString,
        };

    } catch (error: any) {
        logger.error(`网易云音乐解析异常: ${error.message}`);
        return null;
    }
}
