import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  getCachedCharacterAccent,
  loadPackManifest,
  SceneGraphCharacter,
  type CharacterState,
} from '@/shared/character-engine';
import type { SubagentCharacter } from './subagentCharacterIdentity';
import {
  SUBAGENT_DIORAMA_SEAT_Y,
  type SubagentDioramaKind,
  type SubagentDioramaProfile,
} from './subagentDioramaConfig';
import './SubagentDioramaStage.scss';

export interface SubagentDioramaStageProps {
  character: SubagentCharacter;
  profile: SubagentDioramaProfile;
  hovered: boolean;
  onAccentChange?: (accent: string) => void;
}

interface PedestalProps {
  uid: string;
  kind: SubagentDioramaKind;
  accent: string;
}

const PlinthDefs: React.FC<{
  uid: string;
  topFill: string;
  sideFill: string;
}> = ({ uid, topFill, sideFill }) => (
  <defs>
    <linearGradient id={`${uid}_side`} x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stopColor={sideFill} stopOpacity="0.96" />
      <stop offset="50%" stopColor="var(--diorama-base-side-hi)" stopOpacity="0.98" />
      <stop offset="100%" stopColor={sideFill} stopOpacity="0.96" />
    </linearGradient>
    <radialGradient id={`${uid}_top`} cx="50%" cy="35%" r="65%">
      <stop offset="0%" stopColor="var(--diorama-base-top-hi)" />
      <stop offset="100%" stopColor={topFill} />
    </radialGradient>
  </defs>
);

const BasePlinth: React.FC<{
  uid: string;
  accent: string;
  topFill?: string;
  sideFill?: string;
  rx?: number;
  ry?: number;
}> = ({
  uid,
  accent,
  topFill = 'var(--diorama-base-top)',
  sideFill = 'var(--diorama-base-side)',
  rx = 58,
  ry = 13,
}) => (
  <>
    <PlinthDefs uid={uid} topFill={topFill} sideFill={sideFill} />
    <ellipse cx="100" cy="126" rx={rx + 5} ry={ry + 1} fill="var(--diorama-base-shadow)" opacity="0.62" />
    <path
      d={`M${100 - rx} 109 L${100 - rx} 119 A${rx} ${ry} 0 0 0 ${100 + rx} 119 L${100 + rx} 109 Z`}
      fill={`url(#${uid}_side)`}
      stroke="var(--diorama-base-stroke)"
      strokeWidth="1"
    />
    <ellipse
      cx="100"
      cy="109"
      rx={rx}
      ry={ry}
      fill={`url(#${uid}_top)`}
      stroke="var(--diorama-base-stroke)"
      strokeWidth="1"
    />
    <ellipse cx="100" cy="109" rx={rx - 2} ry={ry - 1.5} fill={accent} opacity="0.1" />
    <ellipse
      className="subagent-diorama__contact-shadow"
      cx="100"
      cy="108"
      rx="29"
      ry="6.2"
      fill="var(--diorama-base-shadow)"
      opacity="0.54"
    />
  </>
);

const FrontSpecularRim: React.FC<{
  accent: string;
  strokeWidth?: number;
  opacity?: number;
}> = ({ accent, strokeWidth = 1.5, opacity = 0.56 }) => (
  <path
    d="M48 114.5 A58 13 0 0 0 152 114.5"
    fill="none"
    stroke={accent}
    strokeWidth={strokeWidth}
    opacity={opacity}
    strokeLinecap="round"
  />
);

const DioramaBackSvg: React.FC<PedestalProps> = ({ uid, kind, accent }) => {
  switch (kind) {
    case 'compass':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <BasePlinth uid={uid} accent={accent} />
          <ellipse cx="100" cy="109" rx="49" ry="10.5" fill="none" stroke={accent} strokeWidth="1.2" opacity="0.55" />
          <ellipse
            cx="100"
            cy="109"
            rx="39"
            ry="8.2"
            fill="none"
            stroke={accent}
            strokeWidth="0.9"
            strokeDasharray="2 4"
            opacity="0.5"
          />
          <polygon points="100,96.5 103,103 100,101.5 97,103" fill={accent} opacity="0.82" />
          <polygon points="44,109 53,107 51,109 53,111" fill={accent} opacity="0.85" />
          <polygon points="156,109 147,107 149,109 147,111" fill={accent} opacity="0.85" />
          <g transform="translate(140, 100) rotate(-10) scale(0.9)">
            <rect
              x="0"
              y="2"
              width="18"
              height="6.5"
              rx="3"
              fill="var(--diorama-prop-fill-2)"
              stroke={accent}
              strokeWidth="1"
              strokeOpacity="0.72"
            />
            <line x1="9" y1="2" x2="9" y2="8.5" stroke={accent} strokeWidth="1.6" opacity="0.85" />
          </g>
        </svg>
      );

    case 'scout-hover':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <ellipse cx="100" cy="128" rx="51" ry="9.5" fill="var(--diorama-base-shadow)" opacity="0.58" />
          <g opacity="0.75">
            <line
              className="subagent-diorama__pulse"
              x1="20"
              y1="90"
              x2="43"
              y2="90"
              stroke={accent}
              strokeWidth="1.8"
              strokeLinecap="round"
            />
            <line
              className="subagent-diorama__pulse subagent-diorama__pulse--delay-1"
              x1="26"
              y1="97"
              x2="46"
              y2="97"
              stroke={accent}
              strokeWidth="1.3"
              strokeLinecap="round"
              opacity="0.6"
            />
            <line
              className="subagent-diorama__pulse subagent-diorama__pulse--delay-2"
              x1="16"
              y1="104"
              x2="36"
              y2="104"
              stroke={accent}
              strokeWidth="1.2"
              strokeLinecap="round"
              opacity="0.45"
            />
          </g>
          <g className="subagent-diorama__hover-board">
            <ellipse
              cx="100"
              cy="108"
              rx="56"
              ry="12.5"
              fill="var(--diorama-base-top)"
              stroke={accent}
              strokeWidth="1.5"
              opacity="0.94"
            />
            <ellipse cx="100" cy="108" rx="44" ry="9" fill={accent} opacity="0.16" />
            <ellipse
              className="subagent-diorama__contact-shadow"
              cx="100"
              cy="107"
              rx="28"
              ry="5.8"
              fill="var(--diorama-base-shadow)"
              opacity="0.5"
            />
          </g>
        </svg>
      );

    case 'forest-stone':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <BasePlinth
            uid={uid}
            accent={accent}
            topFill="var(--diorama-stone-top)"
            sideFill="var(--diorama-stone-side)"
          />
          <ellipse
            cx="100"
            cy="109"
            rx="47"
            ry="10"
            fill={accent}
            opacity="0.13"
            stroke={accent}
            strokeWidth="1.05"
            strokeOpacity="0.48"
          />
          <g transform="translate(42, 97)">
            <path d="M6 10 Q2 3 0 0 Q5 2 8 9" fill={accent} opacity="0.86" />
            <path d="M8 10 Q10 2 13 1 Q11 6 9.5 10" fill={accent} opacity="0.72" />
            <ellipse cx="8" cy="10.5" rx="5.5" ry="2" fill="var(--diorama-prop-fill-2)" opacity="0.85" />
          </g>
          <g transform="translate(145, 96)">
            <path d="M5 11 Q2 4 0 2 Q5 4 7 10" fill={accent} opacity="0.72" />
            <path d="M7 11 Q9 2 13 0 Q11 6 9 11" fill={accent} opacity="0.9" />
            <ellipse cx="7" cy="11" rx="5" ry="2" fill="var(--diorama-prop-fill-2)" opacity="0.85" />
          </g>
          <circle className="subagent-diorama__twinkle" cx="35" cy="76" r="2" fill={accent} />
          <circle className="subagent-diorama__twinkle subagent-diorama__twinkle--alt" cx="164" cy="72" r="2.2" fill="#D9F99D" />
          <circle className="subagent-diorama__twinkle" cx="156" cy="86" r="1.4" fill={accent} />
        </svg>
      );

    case 'arcane-rune':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <BasePlinth uid={uid} accent={accent} />
          <ellipse
            className="subagent-diorama__orbit-ring"
            cx="100"
            cy="109"
            rx="68"
            ry="16.5"
            fill="none"
            stroke={accent}
            strokeWidth="1.1"
            strokeDasharray="3 5"
            opacity="0.52"
          />
          <ellipse cx="100" cy="109" rx="48" ry="10.2" fill="none" stroke={accent} strokeWidth="1.25" opacity="0.58" />
          <polygon points="100,98 140,114 60,114" fill="none" stroke={accent} strokeWidth="0.9" opacity="0.42" />
          <g transform="translate(34, 76)">
            <g className="subagent-diorama__float-shard">
              <polygon points="6,0 11,8 6,16 1,8" fill={accent} opacity="0.82" />
              <polygon points="6,2 8.5,8 6,14 3.5,8" fill="#ffffff" opacity="0.35" />
            </g>
          </g>
          <g transform="translate(156, 80)">
            <g className="subagent-diorama__float-shard subagent-diorama__float-shard--alt">
              <polygon points="5,0 9.5,6.5 5,13 0.5,6.5" fill={accent} opacity="0.76" />
              <polygon points="5,2 7,6.5 5,11 3,6.5" fill="#ffffff" opacity="0.35" />
            </g>
          </g>
        </svg>
      );

    case 'astral-ring':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <BasePlinth uid={uid} accent={accent} />
          <ellipse
            className="subagent-diorama__orbit-ring"
            cx="100"
            cy="106"
            rx="72"
            ry="17"
            transform="rotate(-7 100 106)"
            fill="none"
            stroke={accent}
            strokeWidth="1.2"
            opacity="0.58"
          />
          <ellipse
            cx="100"
            cy="109"
            rx="50"
            ry="10.8"
            fill="none"
            stroke={accent}
            strokeWidth="1"
            strokeDasharray="5 4"
            opacity="0.55"
          />
          <path
            className="subagent-diorama__twinkle"
            d="M34 78 L36 82.5 L40.5 84.5 L36 86.5 L34 91 L32 86.5 L27.5 84.5 L32 82.5 Z"
            fill={accent}
          />
          <path
            className="subagent-diorama__twinkle subagent-diorama__twinkle--alt"
            d="M166 72 L167.5 75.5 L171 77 L167.5 78.5 L166 82 L164.5 78.5 L161 77 L164.5 75.5 Z"
            fill="#FDE68A"
          />
          <circle cx="158" cy="98" r="2.2" fill={accent} opacity="0.82" />
        </svg>
      );

    case 'tactical':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <BasePlinth uid={uid} accent={accent} />
          <polygon points="100,97 148,109 100,121 52,109" fill="none" stroke={accent} strokeWidth="1.05" opacity="0.52" />
          <line x1="42" y1="109" x2="49" y2="109" stroke={accent} strokeWidth="1.2" opacity="0.65" />
          <line x1="151" y1="109" x2="158" y2="109" stroke={accent} strokeWidth="1.2" opacity="0.65" />
          <circle cx="52" cy="109" r="2.6" fill={accent} opacity="0.88" />
          <circle cx="148" cy="109" r="2.6" fill={accent} opacity="0.88" />
          <circle cx="100" cy="97" r="2" fill={accent} opacity="0.68" />
          <g className="subagent-diorama__float-shard" opacity="0.75">
            <rect x="28" y="84" width="12" height="2.4" rx="1.2" fill={accent} opacity="0.7" />
            <rect x="31" y="89" width="9" height="2" rx="1" fill={accent} opacity="0.4" />
          </g>
          <g className="subagent-diorama__float-shard subagent-diorama__float-shard--alt" opacity="0.75">
            <rect x="160" y="82" width="13" height="2.4" rx="1.2" fill={accent} opacity="0.7" />
            <rect x="160" y="87" width="8" height="2" rx="1" fill={accent} opacity="0.4" />
          </g>
        </svg>
      );

    case 'audit-stone':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <BasePlinth
            uid={uid}
            accent={accent}
            topFill="var(--diorama-stone-top)"
            sideFill="var(--diorama-stone-side)"
          />
          <ellipse cx="100" cy="109" rx="49" ry="10.5" fill="none" stroke={accent} strokeWidth="1.15" opacity="0.55" />
          <ellipse
            cx="100"
            cy="109"
            rx="43"
            ry="9"
            fill="none"
            stroke={accent}
            strokeWidth="1.4"
            strokeDasharray="1.5 6.5"
            opacity="0.65"
          />
          <path d="M39 98 L35 98 L35 110 L39 110" fill="none" stroke={accent} strokeWidth="1.3" opacity="0.58" strokeLinecap="round" />
          <path d="M161 98 L165 98 L165 110 L161 110" fill="none" stroke={accent} strokeWidth="1.3" opacity="0.58" strokeLinecap="round" />
        </svg>
      );

    case 'craft-wood':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <BasePlinth
            uid={uid}
            accent={accent}
            topFill="var(--diorama-wood-top)"
            sideFill="var(--diorama-wood-side)"
          />
          <ellipse cx="100" cy="109" rx="49" ry="10.5" fill="none" stroke={accent} strokeWidth="1.15" opacity="0.52" />
          <ellipse cx="100" cy="109" rx="38" ry="8" fill="none" stroke={accent} strokeWidth="0.9" opacity="0.34" />
          <g transform="translate(42, 97) scale(0.92)">
            <ellipse cx="8" cy="10.5" rx="6.5" ry="2.5" fill="var(--diorama-prop-fill-2)" stroke="var(--diorama-prop-stroke)" strokeWidth="0.9" />
            <ellipse cx="8" cy="7.2" rx="4.5" ry="2" fill="var(--diorama-prop-fill)" stroke="var(--diorama-prop-stroke)" strokeWidth="0.9" />
            <ellipse cx="8" cy="4.6" rx="2.6" ry="1.4" fill={accent} opacity="0.75" />
          </g>
          <g transform="translate(148, 80) scale(0.95)">
            <g className="subagent-diorama__float-shard">
              <circle cx="6" cy="9" r="10" fill={accent} opacity="0.16" />
              <rect x="2" y="3" width="8" height="11" rx="3.5" fill="var(--diorama-prop-fill-2)" stroke={accent} strokeWidth="1.2" />
              <ellipse cx="6" cy="8.5" rx="2.2" ry="3.4" fill={accent} opacity="0.88" />
              <line x1="6" y1="0" x2="6" y2="3" stroke={accent} strokeWidth="1.1" />
            </g>
          </g>
        </svg>
      );

    case 'uniform':
    default:
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <BasePlinth uid={uid} accent={accent} />
          <ellipse cx="100" cy="109" rx="45" ry="9.5" fill="none" stroke={accent} strokeWidth="1" opacity="0.35" />
        </svg>
      );
  }
};

const DioramaFrontSvg: React.FC<Omit<PedestalProps, 'uid'>> = ({ kind, accent }) => {
  switch (kind) {
    case 'compass':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <FrontSpecularRim accent={accent} strokeWidth={1.6} opacity={0.65} />
          <polygon points="100,122 103,116.5 100,118 97,116.5" fill={accent} opacity="0.9" />
        </svg>
      );

    case 'scout-hover':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <g className="subagent-diorama__hover-board">
            <path
              d="M48 111.5 A56 12.5 0 0 0 152 111.5"
              fill="none"
              stroke={accent}
              strokeWidth="2.1"
              opacity="0.78"
              strokeLinecap="round"
            />
            <path
              d="M68 120 Q100 125.5 132 120"
              fill="none"
              stroke={accent}
              strokeWidth="1.5"
              opacity="0.4"
              strokeDasharray="4 4"
            />
          </g>
        </svg>
      );

    case 'arcane-rune':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <FrontSpecularRim accent={accent} strokeWidth={1.7} opacity={0.68} />
          <circle cx="60" cy="114" r="1.8" fill={accent} opacity="0.82" />
          <circle cx="140" cy="114" r="1.8" fill={accent} opacity="0.82" />
        </svg>
      );

    case 'astral-ring':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <FrontSpecularRim accent={accent} strokeWidth={1.6} opacity={0.65} />
          <path
            d="M36 116 A72 17 0 0 0 164 107"
            fill="none"
            stroke={accent}
            strokeWidth="1.3"
            opacity="0.48"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'tactical':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <FrontSpecularRim accent={accent} strokeWidth={1.5} opacity={0.58} />
          <circle cx="100" cy="121" r="2.2" fill={accent} opacity="0.9" />
        </svg>
      );

    case 'audit-stone':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <FrontSpecularRim accent={accent} strokeWidth={1.5} opacity={0.58} />
          <polygon
            points="100,115 106,118 100,122 94,118"
            fill="var(--diorama-stone-top)"
            stroke={accent}
            strokeWidth="1.1"
          />
        </svg>
      );

    case 'craft-wood':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <FrontSpecularRim accent={accent} strokeWidth={1.6} opacity={0.62} />
        </svg>
      );

    case 'forest-stone':
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <FrontSpecularRim accent={accent} strokeWidth={1.5} opacity={0.56} />
        </svg>
      );

    case 'uniform':
    default:
      return (
        <svg className="subagent-diorama__svg" viewBox="0 0 200 150" aria-hidden="true">
          <FrontSpecularRim accent={accent} strokeWidth={1.3} opacity={0.45} />
        </svg>
      );
  }
};

export const SubagentDioramaStage: React.FC<SubagentDioramaStageProps> = ({
  character,
  profile,
  hovered,
  onAccentChange,
}) => {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, '');
  const [accent, setAccent] = useState<string>(
    () => getCachedCharacterAccent(character.packId, character.characterIndex) ?? profile.fallbackAccent,
  );
  const [actorTop, setActorTop] = useState<number>(10);
  const baselineLockedRef = useRef<boolean>(false);

  const isHeroesPack = character.packId === 'heroes';
  const actorSize = isHeroesPack ? profile.heroActorSize : profile.otherActorSize;
  const seatY = SUBAGENT_DIORAMA_SEAT_Y[profile.kind] + profile.seatDelta;
  const activeState: CharacterState = hovered ? profile.hoverState : profile.idleState;

  // Reset baseline lock whenever character or pedestal changes.
  useEffect(() => {
    baselineLockedRef.current = false;
  }, [character.packId, character.characterIndex, profile.kind, seatY, actorSize]);

  // Resolve real accent from character pack manifest.
  useEffect(() => {
    const cached = getCachedCharacterAccent(character.packId, character.characterIndex);
    if (cached) {
      setAccent(cached);
      onAccentChange?.(cached);
      return;
    }
    setAccent(profile.fallbackAccent);
    onAccentChange?.(profile.fallbackAccent);
    let cancelled = false;
    void loadPackManifest(character.packId)
      .then((manifest) => {
        if (cancelled || !manifest.characters.length) return;
        const idx =
          ((character.characterIndex % manifest.characters.length) + manifest.characters.length)
          % manifest.characters.length;
        const resolved = manifest.characters[idx]?.accent;
        if (resolved) {
          setAccent(resolved);
          onAccentChange?.(resolved);
        }
      })
      .catch(() => {
        // Keep fallback accent if manifest cannot load (e.g. unit test environment).
      });
    return () => {
      cancelled = true;
    };
  }, [character.packId, character.characterIndex, profile.fallbackAccent, onAccentChange]);

  const handleSvgReady = useCallback(
    (svg: SVGSVGElement, viewBox: [number, number, number, number]) => {
      if (baselineLockedRef.current && hovered) return;
      try {
        const bb = svg.getBBox();
        if (!bb || !Number.isFinite(bb.height) || bb.height <= 0 || !viewBox[3]) return;
        const bottomRatio = (bb.y + bb.height - viewBox[1]) / viewBox[3];
        const computed = Math.round(seatY - bottomRatio * actorSize);
        const clamped = Math.max(-16, Math.min(46, computed));
        setActorTop(clamped);
        if (!hovered) {
          baselineLockedRef.current = true;
        }
      } catch {
        // jsdom / detached SVG has no getBBox; keep default seat position.
      }
    },
    [actorSize, hovered, seatY],
  );

  const rigStyle = {
    '--diorama-actor-size': `${actorSize}px`,
    '--diorama-actor-top': `${actorTop}px`,
    '--diorama-actor-dx': `${isHeroesPack ? profile.dx : 0}px`,
    '--diorama-accent': accent,
  } as React.CSSProperties;

  return (
    <div
      className={`subagent-diorama${hovered ? ' is-hovered' : ''}`}
      style={rigStyle}
      data-diorama-kind={profile.kind}
      data-openbitfun-product-component="agent-card"
      data-openbitfun-product-part="character"
    >
      <div className="subagent-diorama__back-layer">
        <DioramaBackSvg uid={uid} kind={profile.kind} accent={accent} />
      </div>
      <div className="subagent-diorama__actor-slot">
        <SceneGraphCharacter
          packId={character.packId}
          characterIndex={character.characterIndex}
          state={activeState}
          animate
          framing="raw"
          fps={20}
          initialPhase={hovered ? 0 : profile.initialPhase}
          size={actorSize}
          onSvgReady={handleSvgReady}
          aria-hidden
        />
      </div>
      <div className="subagent-diorama__front-layer">
        <DioramaFrontSvg kind={profile.kind} accent={accent} />
      </div>
    </div>
  );
};

export default SubagentDioramaStage;
