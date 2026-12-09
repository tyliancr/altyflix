import { useEffect, useRef, useState } from 'react';
import { getSeasonDetails } from '../../services/tmdb';
import { getSeasons, seasonLabel } from '../../utils/seasons';
import { getPosterUrl } from '../../utils/helpers';
import { formatClock, SPEEDS, canBrowserDecodeAc3 } from './playerUtils';

export function SpeedIcon({ className = 'w-6 h-6' }) {
    return (
        <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 21a9 9 0 1 1 9-9" />
            <path d="M12 12l4.5-3" />
            <path d="M21 12h-2M12 3v2M5.6 5.6 7 7M3 12h2" />
        </svg>
    );
}

export function CheckIcon({ className = 'w-4 h-4' }) {
    return (
        <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
    );
}

export function CloseIcon({ className = 'w-6 h-6' }) {
    return (
        <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
        </svg>
    );
}

/* ------------------------------------------------------------------ */
/* Barre de progression : glisser au doigt ou à la souris, saut au relâchement */
/* ------------------------------------------------------------------ */
export function Scrubber({ currentTime, duration, buffered, onSeek, onInteract, compact }) {
    const trackRef = useRef(null);
    const [dragPct, setDragPct] = useState(null);
    const [hoverPct, setHoverPct] = useState(null);

    const pctAt = (clientX) => {
        const rect = trackRef.current?.getBoundingClientRect();
        if (!rect || rect.width === 0) return 0;
        return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };

    const played = dragPct ?? (duration > 0 ? currentTime / duration : 0);
    const bufferedPct = duration > 0 ? Math.min(1, buffered / duration) : 0;
    const previewPct = dragPct ?? hoverPct;
    const active = dragPct !== null;

    return (
        <div
            ref={trackRef}
            role="slider"
            tabIndex={0}
            aria-label="Progression"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration || 0)}
            aria-valuenow={Math.round(currentTime || 0)}
            aria-valuetext={formatClock(currentTime)}
            className={`group relative flex w-full cursor-pointer touch-none items-center ${compact ? 'h-8' : 'h-6'}`}
            onPointerDown={(e) => {
                e.stopPropagation();
                e.currentTarget.setPointerCapture?.(e.pointerId);
                setDragPct(pctAt(e.clientX));
                onInteract?.();
            }}
            onPointerMove={(e) => {
                if (dragPct !== null) {
                    setDragPct(pctAt(e.clientX));
                    onInteract?.();
                } else if (e.pointerType === 'mouse') {
                    setHoverPct(pctAt(e.clientX));
                }
            }}
            onPointerUp={(e) => {
                e.stopPropagation();
                if (dragPct !== null) {
                    onSeek(pctAt(e.clientX) * (duration || 0));
                    setDragPct(null);
                }
            }}
            onPointerCancel={() => setDragPct(null)}
            onPointerLeave={() => setHoverPct(null)}
            onKeyDown={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                    e.preventDefault();
                    e.stopPropagation();
                    onInteract?.();
                    onSeek((currentTime || 0) + (e.key === 'ArrowLeft' ? -10 : 10));
                }
            }}
        >
            {previewPct !== null && duration > 0 && (
                <div
                    className="liquid-glass-pill pointer-events-none absolute bottom-full mb-2.5 -translate-x-1/2 rounded-full px-3 py-1 text-xs font-semibold tabular-nums text-white"
                    style={{ left: `${previewPct * 100}%` }}
                >
                    {formatClock(previewPct * duration)}
                </div>
            )}
            <div className={`relative w-full overflow-hidden rounded-full bg-white/25 transition-[height] duration-150 ${compact ? 'h-[3px]' : (active ? 'h-[7px]' : 'h-[5px] group-hover:h-[7px] group-focus-visible:h-[7px]')}`}>
                <div className="absolute inset-y-0 left-0 bg-white/40" style={{ width: `${bufferedPct * 100}%` }} />
                <div className="absolute inset-y-0 left-0 bg-[#e50914]" style={{ width: `${played * 100}%` }} />
            </div>
            <div
                data-thumb=""
                className={`pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#e50914] shadow-[0_1px_6px_rgba(0,0,0,0.5)] transition-transform duration-150 ${
                    compact
                        ? (active ? 'h-6 w-6' : 'h-[18px] w-[18px]')
                        : (active ? 'h-[18px] w-[18px] scale-100' : 'h-[18px] w-[18px] scale-0 group-hover:scale-100 group-focus-visible:scale-100')
                }`}
                style={{ left: `${played * 100}%` }}
            />
        </div>
    );
}

/* ------------------------------------------------------------------ */
/* Conteneur de panneau : plein écran sur téléphone, fenêtre ancrée sur PC */
/* ------------------------------------------------------------------ */
export function Panel({ compact, title, onClose, children, wide = false }) {
    const ref = useRef(null);

    // À l'ouverture, le focus va sur l'option active : la télécommande fonctionne tout de suite
    useEffect(() => {
        const el = ref.current;
        const target = el?.querySelector('[aria-pressed="true"]') || el?.querySelector('button, select');
        target?.focus({ preventScroll: true });
    }, []);

    if (compact) {
        return (
            <div
                ref={ref}
                data-player-panel=""
                role="dialog"
                aria-label={typeof title === 'string' ? title : 'Panneau lecteur'}
                className="liquid-glass-sheet player-fade-in absolute inset-0 z-[60] flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] text-white"
                onPointerUp={(e) => e.stopPropagation()}
            >
                <div className="flex items-center justify-between gap-4 border-b border-white/[0.09] px-5 py-4">
                    {typeof title === 'string' ? <h2 className="text-xl font-bold tracking-tight">{title}</h2> : title}
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label="Fermer"
                        className="liquid-glass-pill grid h-10 w-10 flex-none place-items-center rounded-full text-white/85 active:scale-95"
                    >
                        <CloseIcon className="h-5 w-5" />
                    </button>
                </div>
                <div className="player-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
            </div>
        );
    }

    return (
        <div
            ref={ref}
            data-player-panel=""
            role="dialog"
            aria-label={typeof title === 'string' ? title : 'Panneau lecteur'}
            className={`liquid-glass-panel player-pop-in absolute bottom-[6.5rem] right-6 z-[60] flex max-h-[min(70vh,540px)] flex-col overflow-hidden rounded-2xl text-white ${wide ? 'w-[min(90vw,470px)]' : 'w-[min(90vw,360px)]'}`}
            onPointerUp={(e) => e.stopPropagation()}
            onPointerMove={(e) => e.stopPropagation()}
        >
            <div className="relative z-10 flex items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3.5">
                {typeof title === 'string' ? <h2 className="text-[16px] font-bold tracking-tight text-white">{title}</h2> : title}
                <button
                    type="button"
                    onClick={onClose}
                    aria-label="Fermer"
                    className="grid h-8 w-8 flex-none place-items-center rounded-full text-white/60 transition-colors hover:bg-white/10 hover:text-white cursor-pointer"
                >
                    <CloseIcon className="h-4 w-4" />
                </button>
            </div>
            <div className="player-scroll relative z-10 min-h-0 flex-1 overflow-y-auto px-4 py-3.5">{children}</div>
        </div>
    );
}

function ChevronIcon({ className = 'w-5 h-5' }) {
    return (
        <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M6 9l6 6 6-6" />
        </svg>
    );
}

function SectionTitle({ children }) {
    return <h3 className="mb-1.5 px-2.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/45">{children}</h3>;
}

function OptionRow({ selected, onClick, children, badge }) {
    return (
        <button
            type="button"
            onClick={onClick}
            aria-pressed={selected}
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13.5px] leading-tight transition-colors duration-150 cursor-pointer ${
                selected ? 'bg-white/[0.12] font-semibold text-white' : 'text-white/65 hover:bg-white/[0.07] hover:text-white'
            }`}
        >
            <span className="flex w-4 flex-none justify-center text-white">{selected && <CheckIcon className="h-3.5 w-3.5" />}</span>
            <span className="min-w-0 flex-1 truncate">{children}</span>
            {badge && (
                <span className="flex-none rounded bg-white/[0.10] px-1.5 py-px text-[10px] font-semibold leading-4 text-white/65">{badge}</span>
            )}
        </button>
    );
}

function Switch({ checked, onToggle, children }) {
    return (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            onClick={onToggle}
            className="mt-2 flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] text-white/70 transition-colors hover:bg-white/[0.07] hover:text-white cursor-pointer"
        >
            <span>{children}</span>
            <span className={`relative h-5 w-9 flex-none rounded-full transition-colors duration-200 ${checked ? 'bg-[#e50914]' : 'bg-white/20'}`}>
                <span className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform duration-200 ${checked ? 'translate-x-4' : ''}`} />
            </span>
        </button>
    );
}

// « Français (Option 2) » → « Français » + pastille « 2 »
function splitSubtitleLabel(label = '') {
    const m = String(label).match(/^(.*?)\s*\((?:Option|Version)\s*(\d+)\)\s*$/i);
    return m ? { name: m[1], badge: m[2] } : { name: label, badge: null };
}

function extractTorrentMeta(st) {
    const raw = String(st?.rawTitle || '');
    const indexerMatch = raw.match(/⚙️\s*([^\n\r]+)/);
    const indexer = indexerMatch ? indexerMatch[1].trim() : (st?.provider === 'frenchio' ? 'Frenchio' : 'Torrentio');
    const res = st?.quality || (st?.tierKey === '4k' ? '4K' : st?.tierKey === '1080p' ? '1080p' : st?.tierKey === '720p' ? '720p' : 'HD');
    const prefix = (st?.isCached || st?.verifiedReady) ? '[TB+]' : '[TB]';
    const providerLabel = st?.provider === 'frenchio' ? 'Frenchio' : 'Torrentio';
    const title = `${prefix} ${providerLabel} ${res}`;
    const flags = [];
    if (st?.isFrench) flags.push('🇫🇷');
    if (st?.isVostfr && !st?.isFrench) flags.push('VOSTFR');
    if (/\bmulti\b/i.test(`${st?.filename || ''} ${raw}`)) flags.push('Multi');
    return {
        title,
        filename: st?.filename || raw.split('\n')[0] || 'Source vidéo',
        seeds: Number.isFinite(Number(st?.seeds)) ? Number(st.seeds) : null,
        size: st?.size || '',
        indexer,
        flags: flags.join(' · '),
        ready: Boolean(st?.isCached || st?.verifiedReady) && !st?.isDownloading
    };
}

/* ------------------------------------------------------------------ */
/* Pistes audio, sous-titres et torrents                               */
/* ------------------------------------------------------------------ */
export function AudioSubsPanel({
    compact,
    onClose,
    hasTrueVf,
    currentAudioLang,
    onSelectAudio,
    audioTracks = [],
    selectedAudioIndex = null,
    onSelectAudioTrack,
    subtitles,
    selectedSubtitleId,
    onSelectSubtitle,
    streams,
    activeStream,
    onSelectStream,
    subtitlesAlwaysOn,
    onToggleAlwaysOn
}) {
    const allStreams = (Array.isArray(streams) ? streams : []).filter(st => !st.isDead);
    const ac3Supported = canBrowserDecodeAc3();
    const sortedStreams = [...allStreams].sort((a, b) => {
        const aReady = (a.isCached || a.verifiedReady) && !a.isDownloading ? 1 : 0;
        const bReady = (b.isCached || b.verifiedReady) && !b.isDownloading ? 1 : 0;
        if (aReady !== bReady) return bReady - aReady;
        return (Number(b.seeds) || 0) - (Number(a.seeds) || 0);
    });

    const hasEmbeddedAudio = Array.isArray(audioTracks) && audioTracks.length > 0;
    const hasVo = sortedStreams.some(s =>
        !s.isFrench || /\bmulti\b|multi\s*audio/i.test(`${s.filename || ''} ${s.rawTitle || ''}`)
    );

    const fallbackAudioCards = [];
    if (hasTrueVf) {
        fallbackAudioCards.push({
            id: 'vf',
            label: 'Français',
            detail: 'Piste française (VF)',
            selected: currentAudioLang === 'vf',
            onClick: () => onSelectAudio('vf')
        });
    }
    if (hasVo || !hasTrueVf) {
        fallbackAudioCards.push({
            id: 'vo',
            label: 'Version originale',
            detail: activeStream?.hasUnsupportedAudio && !ac3Supported ? 'Compatibility Track (AAC)' : 'Piste originale',
            selected: currentAudioLang === 'vo' || !hasTrueVf,
            onClick: () => onSelectAudio('vo')
        });
    }

    return (
        <Panel compact={compact} title="Pistes audio & Torrents" onClose={onClose} wide>
            <div className="space-y-4">
                {/* 1. Pistes audio (même verre fumé sombre qu'Altyflix) */}
                <section className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3">
                    <h3 className="mb-2.5 px-1.5 text-[15px] font-bold tracking-tight text-white">Pistes audio</h3>
                    <div className="space-y-1">
                        {hasEmbeddedAudio ? audioTracks.map((track) => {
                            const selected = selectedAudioIndex === track.index;
                            return (
                                <button
                                    key={track.index}
                                    type="button"
                                    aria-pressed={selected}
                                    onClick={() => onSelectAudioTrack?.(track)}
                                    className={`flex w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150 cursor-pointer ${
                                        selected
                                            ? 'liquid-glass-card-active text-white'
                                            : 'liquid-glass-card-idle text-white/85'
                                    }`}
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="truncate text-[14.5px] font-medium leading-snug text-white">
                                            {track.label}
                                        </div>
                                        <div className="truncate text-[12px] leading-snug text-white/50">
                                            {track.detail}
                                        </div>
                                    </div>
                                    {selected && (
                                        <span className="h-2.5 w-2.5 flex-none rounded-full bg-[#22c55e] shadow-[0_0_8px_rgba(34,197,94,0.7)]" aria-hidden="true" />
                                    )}
                                </button>
                            );
                        }) : fallbackAudioCards.map((item) => (
                            <button
                                key={item.id}
                                type="button"
                                aria-pressed={item.selected}
                                onClick={item.onClick}
                                className={`flex w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150 cursor-pointer ${
                                    item.selected
                                        ? 'liquid-glass-card-active text-white'
                                        : 'liquid-glass-card-idle text-white/85'
                                }`}
                            >
                                <div className="min-w-0 flex-1">
                                    <div className="truncate text-[14.5px] font-medium leading-snug text-white">
                                        {item.label}
                                    </div>
                                    <div className="truncate text-[12px] leading-snug text-white/50">
                                        {item.detail}
                                    </div>
                                </div>
                                {item.selected && (
                                    <span className="h-2.5 w-2.5 flex-none rounded-full bg-[#22c55e] shadow-[0_0_8px_rgba(34,197,94,0.7)]" aria-hidden="true" />
                                )}
                            </button>
                        ))}
                    </div>
                </section>

                {/* 2. Sous-titres (compact) */}
                <section className="rounded-2xl border border-white/[0.07] bg-white/[0.03] p-3">
                    <SectionTitle>Sous-titres</SectionTitle>
                    <div className="space-y-0.5">
                        <OptionRow selected={selectedSubtitleId === 'off'} onClick={() => onSelectSubtitle('off')}>Désactivés</OptionRow>
                        {subtitles.map(sub => {
                            const { name, badge } = splitSubtitleLabel(sub.label);
                            const versionBadge = sub.hint || badge;
                            return (
                                <OptionRow key={sub.id} selected={selectedSubtitleId === sub.id} onClick={() => onSelectSubtitle(sub.id)} badge={versionBadge}>
                                    {name}
                                </OptionRow>
                            );
                        })}
                    </div>
                    <Switch checked={subtitlesAlwaysOn} onToggle={onToggleAlwaysOn}>Toujours activer</Switch>
                </section>

                {/* 3. Torrents en dessous */}
                {sortedStreams.length > 0 && (
                    <section className="space-y-2">
                        <div className="flex items-center justify-between px-1">
                            <span className="text-[12px] font-medium text-white/60">
                                Torrents disponibles ({sortedStreams.length})
                            </span>
                            {hasTrueVf && (
                                <span className="text-[11px] font-medium text-white/55">Multi Audio / 🇫🇷</span>
                            )}
                        </div>
                        <div className="space-y-2">
                            {sortedStreams.map((st, idx) => {
                                const meta = extractTorrentMeta(st);
                                const selected = (activeStream?.id != null && activeStream.id === st.id) ||
                                    (activeStream?.url != null && (activeStream.url === st.url || (st.directUrl && activeStream.url === st.directUrl)));
                                return (
                                    <button
                                        key={st.id || st.url || idx}
                                        type="button"
                                        aria-pressed={selected}
                                        onClick={() => onSelectStream(st)}
                                        className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-3 text-left transition-colors duration-150 cursor-pointer ${
                                            selected
                                                ? 'border-[#22c55e]/60 bg-white/[0.11]'
                                                : 'border-white/[0.07] bg-white/[0.05] hover:bg-white/[0.09]'
                                        }`}
                                    >
                                        <div className="min-w-0 flex-1 space-y-1">
                                            <div className="flex items-center gap-2">
                                                <span className="truncate text-[14px] font-bold text-white">
                                                    {meta.title}
                                                </span>
                                                {selected && (
                                                    <span className="rounded bg-[#22c55e]/20 px-1.5 py-0.5 text-[10px] font-semibold text-[#4ade80]">
                                                        En cours
                                                    </span>
                                                )}
                                            </div>
                                            <p className="line-clamp-2 break-all text-[11.5px] leading-snug text-white/65">
                                                {meta.filename}
                                            </p>
                                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-white/55">
                                                {meta.seeds !== null && <span>👤 {meta.seeds}</span>}
                                                {meta.size && <span>💾 {meta.size}</span>}
                                                {meta.indexer && <span>⚙️ {meta.indexer}</span>}
                                                {meta.flags && <span>{meta.flags}</span>}
                                            </div>
                                        </div>
                                        <span
                                            className={`grid h-9 w-9 flex-none place-items-center rounded-full transition-transform duration-150 ${
                                                meta.ready
                                                    ? 'bg-[#22c55e] text-white shadow-[0_2px_10px_rgba(34,197,94,0.35)]'
                                                    : 'bg-white/15 text-white/75'
                                            }`}
                                            aria-hidden="true"
                                        >
                                            <svg className="ml-0.5 h-3.5 w-3.5 fill-current" viewBox="0 0 24 24">
                                                <path d="M8 5v14l11-7z" />
                                            </svg>
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    </section>
                )}
            </div>
        </Panel>
    );
}

/* ------------------------------------------------------------------ */
/* Vitesse de lecture                                                  */
/* ------------------------------------------------------------------ */
export function SpeedPanel({ compact, onClose, rate, onSelect }) {
    return (
        <Panel compact={compact} title="Vitesse de lecture" onClose={onClose}>
            <div className={`flex h-full flex-col justify-center ${compact ? 'pb-10' : 'py-4'}`}>
                <div className="relative mx-2 flex items-center justify-between">
                    <div className="absolute inset-x-6 top-[11px] h-[2px] rounded-full bg-white/15" />
                    {SPEEDS.map(s => {
                        const isSelected = rate === s;
                        return (
                            <button
                                key={s}
                                type="button"
                                onClick={() => onSelect(s)}
                                aria-pressed={isSelected}
                                className="group relative z-10 flex w-14 flex-col items-center gap-2.5 rounded-lg py-1 cursor-pointer"
                            >
                                <span
                                    className={`rounded-full transition-all duration-200 ${
                                        isSelected
                                            ? 'h-5 w-5 bg-white ring-4 ring-white/20 shadow-[0_0_12px_rgba(255,255,255,0.45)]'
                                            : 'mt-[5px] h-2.5 w-2.5 bg-white/45 group-hover:scale-125 group-hover:bg-white/85'
                                    }`}
                                />
                                <span className={`text-xs transition-colors ${isSelected ? 'font-bold text-white' : 'text-white/55 group-hover:text-white/90'}`}>
                                    {s === 1 ? 'Normale' : `${s}x`}
                                </span>
                            </button>
                        );
                    })}
                </div>
            </div>
        </Panel>
    );
}

/* ------------------------------------------------------------------ */
/* Épisodes (verre fumé fin et compact)                                */
/* ------------------------------------------------------------------ */
export function EpisodesPanel({ compact, onClose, show, season, episode, progress = 0, onSelect }) {
    const seasons = getSeasons(show);
    const [viewSeason, setViewSeason] = useState(season);
    const [pickingSeason, setPickingSeason] = useState(false);
    const [episodes, setEpisodes] = useState([]);
    const [loading, setLoading] = useState(true);
    const currentRef = useRef(null);

    useEffect(() => {
        let live = true;
        if (!show?.id) return undefined;
        setLoading(true);
        getSeasonDetails(show.id, viewSeason)
            .then(data => { if (live) setEpisodes(data?.episodes || []); })
            .catch(() => { if (live) setEpisodes([]); })
            .finally(() => { if (live) setLoading(false); });
        return () => { live = false; };
    }, [show?.id, viewSeason]);

    // L'épisode en cours est centré et reçoit le focus (télécommande)
    useEffect(() => {
        if (loading || pickingSeason) return;
        const el = currentRef.current;
        if (!el) return;
        el.scrollIntoView({ block: 'center' });
        el.querySelector('button')?.focus({ preventScroll: true });
    }, [loading, pickingSeason]);

    const currentSeasonLabel = seasonLabel(seasons.find(s => s.season_number === viewSeason) || { season_number: viewSeason });

    const header = (
        <div className="min-w-0">
            {show?.name && (
                <p className="truncate text-[11px] font-medium text-white/45">
                    {show.name}
                </p>
            )}
            {seasons.length > 1 ? (
                <button
                    type="button"
                    onClick={() => setPickingSeason(v => !v)}
                    aria-expanded={pickingSeason}
                    className="-ml-1.5 mt-0.5 inline-flex items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-[16px] font-bold tracking-tight text-white transition-colors hover:bg-white/10 cursor-pointer"
                >
                    <span>{currentSeasonLabel}</span>
                    <ChevronIcon className={`h-4 w-4 text-white/70 transition-transform duration-200 ${pickingSeason ? 'rotate-180' : ''}`} />
                </button>
            ) : (
                <h2 className="mt-0.5 text-[16px] font-bold tracking-tight text-white">{currentSeasonLabel}</h2>
            )}
        </div>
    );

    return (
        <Panel compact={compact} title={header} onClose={onClose} wide>
            {pickingSeason ? (
                <div className="space-y-0.5">
                    {seasons.map(s => (
                        <OptionRow
                            key={s.season_number}
                            selected={s.season_number === viewSeason}
                            onClick={() => { setViewSeason(s.season_number); setPickingSeason(false); }}
                            badge={s.episode_count ? `${s.episode_count} ép.` : null}
                        >
                            {seasonLabel(s)}
                        </OptionRow>
                    ))}
                </div>
            ) : loading ? (
                <div className="flex h-36 items-center justify-center">
                    <span className="h-8 w-8 animate-spin rounded-full border-[3px] border-[#e50914] border-t-transparent" />
                </div>
            ) : episodes.length === 0 ? (
                <p className="py-10 text-center text-sm text-white/50">Aucun épisode pour cette saison.</p>
            ) : (
                <ol className="space-y-1.5">
                    {episodes.map(ep => {
                        const isCurrent = viewSeason === season && ep.episode_number === episode;
                        return (
                            <li key={ep.episode_number} ref={isCurrent ? currentRef : null}>
                                <button
                                    type="button"
                                    aria-current={isCurrent ? 'true' : undefined}
                                    onClick={() => onSelect(viewSeason, ep.episode_number)}
                                    className={`group flex w-full items-center gap-3 rounded-xl p-2 text-left transition-colors duration-150 cursor-pointer ${
                                        isCurrent ? 'liquid-glass-card-active' : 'liquid-glass-card-idle'
                                    }`}
                                >
                                    {/* Miniature 16:9 compacte */}
                                    <div className="relative aspect-video w-28 flex-none overflow-hidden rounded-lg bg-white/[0.06] ring-1 ring-inset ring-white/10">
                                        {ep.still_path ? (
                                            <img
                                                src={getPosterUrl(ep.still_path, 'w300')}
                                                alt=""
                                                loading="lazy"
                                                decoding="async"
                                                className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                                            />
                                        ) : (
                                            <div className="grid h-full w-full place-items-center text-xs font-semibold text-white/30">
                                                É{ep.episode_number}
                                            </div>
                                        )}

                                        <span
                                            className={`absolute inset-0 grid place-items-center bg-black/30 transition-opacity duration-150 ${
                                                isCurrent ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                                            }`}
                                        >
                                            <span className="grid h-7 w-7 place-items-center rounded-full bg-black/55 backdrop-blur-md ring-1 ring-white/30">
                                                <svg className="ml-0.5 h-3 w-3 fill-white" viewBox="0 0 24 24" aria-hidden="true">
                                                    <path d="M8 5v14l11-7z" />
                                                </svg>
                                            </span>
                                        </span>

                                        <span className="absolute left-1.5 top-1.5 rounded bg-black/65 px-1.5 py-px text-[10px] font-bold tabular-nums text-white/90">
                                            É{ep.episode_number}
                                        </span>

                                        {isCurrent && (
                                            <span className="absolute inset-x-0 bottom-0 h-[3px] bg-white/25">
                                                <span
                                                    className="block h-full bg-[#e50914]"
                                                    style={{ width: `${Math.round(Math.max(0.04, Math.min(1, progress)) * 100)}%` }}
                                                />
                                            </span>
                                        )}
                                    </div>

                                    {/* Titre, durée et synopsis concis */}
                                    <div className="min-w-0 flex-1 pr-1">
                                        <div className="flex items-center justify-between gap-2">
                                            <span className={`truncate text-[13.5px] font-semibold leading-snug ${isCurrent ? 'text-white' : 'text-white/85 group-hover:text-white'}`}>
                                                {ep.name || `Épisode ${ep.episode_number}`}
                                            </span>
                                            {ep.runtime ? (
                                                <span className="flex-none text-[11px] tabular-nums text-white/45">
                                                    {ep.runtime} min
                                                </span>
                                            ) : null}
                                        </div>

                                        {isCurrent && (
                                            <div className="mt-0.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-white/75">
                                                <span className="h-1.5 w-1.5 rounded-full bg-[#e50914]" />
                                                <span>En cours</span>
                                            </div>
                                        )}

                                        {ep.overview && (
                                            <p className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-white/50">
                                                {ep.overview}
                                            </p>
                                        )}
                                    </div>
                                </button>
                            </li>
                        );
                    })}
                </ol>
            )}
        </Panel>
    );
}
