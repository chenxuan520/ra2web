import { estimatedCombatWeapons, isObservedLivingUnit } from "./observedUnit";
import { GameApi, GameMath, MovementZone, ObjectType, TechnoRules, UnitData, Vector2, ZoneType } from "../../../game-api";
import { isOwnedByNeutral } from "./utils";

export interface RememberedEnemyBuilding {
    id: number;
    name: string;
    owner: string;
    rules: TechnoRules;
    tile: { rx: number; ry: number };
    foundation: { width: number; height: number };
    isArmedDefense: boolean;
    lastSeenTick: number;
}

export interface RememberedEnemyUnit {
    id: number;
    name: string;
    owner: string;
    type: ObjectType;
    zone?: ZoneType;
    rules: TechnoRules;
    tile: { rx: number; ry: number };
    veteranLevel?: number;
    lastSeenTick: number;
    /** Sliding-window motion anchor used to compute smoothed deterministic velocity (tiles/tick) */
    anchorRx: number;
    anchorRy: number;
    anchorTick: number;
    vx: number;
    vy: number;
    speed: number;
}

export interface EnemyArmyCluster {
    centroid: Vector2;
    velocity: Vector2;
    projectedPos: Vector2;
    speed: number;
    count: number;
    isMoving: boolean;
    unitIds: number[];
}

export interface EnemyMovementSummary {
    tick: number;
    mainArmy: EnemyArmyCluster | undefined;
    movingSquads: EnemyArmyCluster[];
}

interface PlayerIntelState {
    lastUpdatedTick: number;
    buildings: Map<number, RememberedEnemyBuilding>;
    mobileUnits: Map<number, RememberedEnemyUnit>;
    cachedMovementSummary?: EnemyMovementSummary;
}

const intelByGame = new WeakMap<GameApi, Map<string, PlayerIntelState>>();

// Mobile unit memory decays after 750 ticks (~50s) if unseen in shroud/gap
const MOBILE_MEMORY_TICKS = 750;
// Velocity window: measure displacement over 18..75 ticks (~1.2s..5s) for smooth heading vectors
const VELOCITY_MIN_WINDOW_TICKS = 12;
const VELOCITY_MAX_WINDOW_TICKS = 60;
const PREDICTION_HORIZON_TICKS = 75;

/**
 * In RA2, a civilian building with `canBeOccupied` only belongs to an enemy combatant
 * while enemy infantry are garrisoned inside it (evacuation immediately reverts ownership to Civilian).
 */
export function isArmedEnemyStructure(unit: Pick<UnitData, "type" | "rules">): boolean {
    if ((unit.type as any) !== ObjectType.Building && unit.rules?.type !== ObjectType.Building) {
        return false;
    }
    return Boolean(unit.rules?.primary || unit.rules?.secondary || unit.rules?.canBeOccupied);
}

/**
 * Estimate anti-ground weapon range of an enemy defensive structure (including garrisoned civilian buildings).
 */
export function estimatedDefenseRange(unit: UnitData, game?: GameApi): number {
    const weapons = estimatedCombatWeapons(unit, game);
    let maxRange = 0;
    for (const w of weapons) {
        if (w?.projectileRules?.isAntiGround && (w.maxRange ?? 0) > maxRange) {
            maxRange = w.maxRange;
        }
    }
    if (maxRange > 0) return maxRange;
    if (unit.rules?.canBeOccupied) return 6.5;
    return 0;
}

function getIntelState(game: GameApi, playerName: string): PlayerIntelState {
    let players = intelByGame.get(game);
    if (!players) {
        players = new Map();
        intelByGame.set(game, players);
    }
    let state = players.get(playerName);
    const tick = game.getCurrentTick();
    if (!state || tick < state.lastUpdatedTick) {
        state = {
            lastUpdatedTick: -1,
            buildings: new Map(),
            mobileUnits: new Map(),
        };
        players.set(playerName, state);
    }
    return state;
}

/**
 * Refresh legal enemy observations and deterministic unit movement vectors for `playerName`.
 * Uses ONLY `game.getVisibleUnits(playerName, "enemy")` and `game.mapApi.isVisibleTile`.
 */
export function updateEnemyIntel(game: GameApi, playerName: string): PlayerIntelState {
    const state = getIntelState(game, playerName);
    const tick = game.getCurrentTick();
    if (state.lastUpdatedTick === tick) {
        return state;
    }
    state.lastUpdatedTick = tick;
    state.cachedMovementSummary = undefined;

    const visibleIds = game.getVisibleUnits(playerName, "enemy", () => true);
    const currentlyVisibleSet = new Set<number>(visibleIds);

    for (const id of visibleIds) {
        const unit = game.getUnitData(id);
        if (!isObservedLivingUnit(unit) || isOwnedByNeutral(unit)) continue;
        const isBuilding = (unit.type as any) === ObjectType.Building || unit.rules?.type === ObjectType.Building;
        if (isBuilding) {
            state.buildings.set(id, {
                id,
                name: unit.name,
                owner: unit.owner,
                rules: unit.rules,
                tile: { rx: unit.tile.rx, ry: unit.tile.ry },
                foundation: {
                    width: unit.foundation?.width ?? 2,
                    height: unit.foundation?.height ?? 2,
                },
                isArmedDefense: isArmedEnemyStructure(unit),
                lastSeenTick: tick,
            });
        } else if (unit.rules?.isSelectableCombatant && !unit.rules?.harvester) {
            const prev = state.mobileUnits.get(id);
            let anchorRx = unit.tile.rx;
            let anchorRy = unit.tile.ry;
            let anchorTick = tick;
            let vx = 0;
            let vy = 0;
            let speed = 0;

            if (prev && tick > prev.lastSeenTick && tick - prev.lastSeenTick <= 90) {
                const dtFromAnchor = tick - prev.anchorTick;
                if (dtFromAnchor >= VELOCITY_MIN_WINDOW_TICKS && dtFromAnchor <= VELOCITY_MAX_WINDOW_TICKS) {
                    anchorRx = prev.anchorRx;
                    anchorRy = prev.anchorRy;
                    anchorTick = prev.anchorTick;
                    vx = (unit.tile.rx - anchorRx) / dtFromAnchor;
                    vy = (unit.tile.ry - anchorRy) / dtFromAnchor;
                    speed = GameMath.sqrt(vx * vx + vy * vy);
                } else if (dtFromAnchor > VELOCITY_MAX_WINDOW_TICKS) {
                    // Roll anchor forward smoothly so recent turns update promptly
                    const dtStep = tick - prev.lastSeenTick;
                    if (dtStep > 0) {
                        const instVx = (unit.tile.rx - prev.tile.rx) / dtStep;
                        const instVy = (unit.tile.ry - prev.tile.ry) / dtStep;
                        vx = prev.vx * 0.45 + instVx * 0.55;
                        vy = prev.vy * 0.45 + instVy * 0.55;
                        speed = GameMath.sqrt(vx * vx + vy * vy);
                    }
                    const backTicks = 24;
                    anchorRx = unit.tile.rx - vx * backTicks;
                    anchorRy = unit.tile.ry - vy * backTicks;
                    anchorTick = tick - backTicks;
                } else {
                    // Very early (< 12 ticks since first spotted): estimate from initial displacement
                    anchorRx = prev.anchorRx;
                    anchorRy = prev.anchorRy;
                    anchorTick = prev.anchorTick;
                    if (dtFromAnchor > 0) {
                        vx = (unit.tile.rx - anchorRx) / dtFromAnchor;
                        vy = (unit.tile.ry - anchorRy) / dtFromAnchor;
                        speed = GameMath.sqrt(vx * vx + vy * vy);
                    }
                }
                // Clamp impossible teleport spikes (e.g. Chronosphere)
                if (speed > 1.2) {
                    anchorRx = unit.tile.rx;
                    anchorRy = unit.tile.ry;
                    anchorTick = tick;
                    vx = 0;
                    vy = 0;
                    speed = 0;
                }
            }

            state.mobileUnits.set(id, {
                id,
                name: unit.name,
                owner: unit.owner,
                type: (unit.type ?? unit.rules.type) as ObjectType,
                zone: unit.zone,
                rules: unit.rules,
                tile: { rx: unit.tile.rx, ry: unit.tile.ry },
                veteranLevel: unit.veteranLevel,
                lastSeenTick: tick,
                anchorRx,
                anchorRy,
                anchorTick,
                vx,
                vy,
                speed,
            });
        }
    }

    // Purge remembered buildings whose tiles are currently visible if they are no longer visible as enemy units
    for (const [id, b] of state.buildings) {
        if (currentlyVisibleSet.has(id)) continue;
        const tile = game.mapApi?.getTile?.(b.tile.rx, b.tile.ry);
        if (!tile || (game.mapApi?.isVisibleTile && game.mapApi.isVisibleTile(tile, playerName))) {
            state.buildings.delete(id);
        }
    }

    // Purge expired or visibly absent mobile units
    for (const [id, u] of state.mobileUnits) {
        if (currentlyVisibleSet.has(id)) continue;
        if (tick - u.lastSeenTick > MOBILE_MEMORY_TICKS) {
            state.mobileUnits.delete(id);
            continue;
        }
        const tile = game.mapApi?.getTile?.(u.tile.rx, u.tile.ry);
        if (tile && game.mapApi?.isVisibleTile && game.mapApi.isVisibleTile(tile, playerName)) {
            state.mobileUnits.delete(id);
        }
    }

    return state;
}

/**
 * Test whether a tracked enemy unit or cluster at `pos` with velocity `(vx, vy)` is actively heading toward `target`.
 */
export function isVectorHeadingToward(
    pos: Vector2,
    vx: number,
    vy: number,
    target: Vector2,
    maxDist = 34,
    corridorRadius = 13,
    minClosingSpeed = 0.032,
): { approaching: boolean; closingSpeed: number; distance: number; closestApproach: number } {
    const toTarget = target.clone().sub(pos);
    const distance = toTarget.length();
    if (distance <= 0.01) {
        return { approaching: true, closingSpeed: 0, distance: 0, closestApproach: 0 };
    }
    if (distance > maxDist) {
        return { approaching: false, closingSpeed: 0, distance, closestApproach: distance };
    }
    const dirX = toTarget.x / distance;
    const dirY = toTarget.y / distance;
    const closingSpeed = vx * dirX + vy * dirY;
    const speed = GameMath.sqrt(vx * vx + vy * vy);
    if (closingSpeed < minClosingSpeed || speed < minClosingSpeed) {
        return { approaching: false, closingSpeed, distance, closestApproach: distance };
    }
    // Perpendicular distance from target to the velocity ray
    const rayDirX = vx / speed;
    const rayDirY = vy / speed;
    const along = toTarget.x * rayDirX + toTarget.y * rayDirY;
    const perpX = toTarget.x - rayDirX * Math.max(0, along);
    const perpY = toTarget.y - rayDirY * Math.max(0, along);
    const closestApproach = GameMath.sqrt(perpX * perpX + perpY * perpY);
    return {
        approaching: closestApproach <= corridorRadius,
        closingSpeed,
        distance,
        closestApproach,
    };
}

/**
 * Summarize currently observed/freshly-seen enemy combat clusters and their movement vectors
 * so our army, flank pincers, heists, and harvesters react dynamically to enemy troop movements!
 */
export function getEnemyMovementSummary(game: GameApi, playerName: string): EnemyMovementSummary {
    const state = updateEnemyIntel(game, playerName);
    if (state.cachedMovementSummary) {
        return state.cachedMovementSummary;
    }
    const tick = game.getCurrentTick();
    // Use currently visible or very recently observed (<= 60 ticks) mobile enemy vehicles/aircraft
    const freshUnits = [...state.mobileUnits.values()]
        .filter(
            (u) =>
                tick - u.lastSeenTick <= 60 &&
                (u.type === ObjectType.Vehicle || u.rules.type === ObjectType.Vehicle || u.zone === ZoneType.Air),
        )
        .sort((a, b) => a.id - b.id);

    const visited = new Set<number>();
    const clusters: EnemyArmyCluster[] = [];

    for (const seed of freshUnits) {
        if (visited.has(seed.id)) continue;
        visited.add(seed.id);
        const group = [seed];
        for (let head = 0; head < group.length; head++) {
            const cur = group[head];
            for (const other of freshUnits) {
                if (visited.has(other.id)) continue;
                const dx = cur.tile.rx - other.tile.rx;
                const dy = cur.tile.ry - other.tile.ry;
                if (dx * dx + dy * dy <= 14 * 14) {
                    visited.add(other.id);
                    group.push(other);
                }
            }
        }

        const n = group.length;
        const cx = group.reduce((s, u) => s + u.tile.rx, 0) / n;
        const cy = group.reduce((s, u) => s + u.tile.ry, 0) / n;
        const vx = group.reduce((s, u) => s + u.vx, 0) / n;
        const vy = group.reduce((s, u) => s + u.vy, 0) / n;
        const speed = GameMath.sqrt(vx * vx + vy * vy);
        const centroid = new Vector2(cx, cy);
        const velocity = new Vector2(vx, vy);
        const projectedPos = new Vector2(cx + vx * PREDICTION_HORIZON_TICKS, cy + vy * PREDICTION_HORIZON_TICKS);

        clusters.push({
            centroid,
            velocity,
            projectedPos,
            speed,
            count: n,
            isMoving: speed >= 0.032,
            unitIds: group.map((u) => u.id),
        });
    }

    clusters.sort((a, b) => b.count - a.count || b.speed - a.speed);
    const mainArmy = clusters.find((c) => c.count >= 3);
    const movingSquads = clusters.filter((c) => c.isMoving);

    const summary: EnemyMovementSummary = {
        tick,
        mainArmy,
        movingSquads,
    };
    state.cachedMovementSummary = summary;
    return summary;
}

/**
 * Predict armed enemy units that are EITHER already inside `directRadius` of `targetPt`
 * OR actively moving on a trajectory toward `targetPt` within `approachRadius`!
 */
export function predictIncomingThreatsToPoint(
    game: GameApi,
    playerName: string,
    targetPt: Vector2,
    directRadius: number,
    approachRadius = 30,
    corridorRadius = 13,
): RememberedEnemyUnit[] {
    const state = updateEnemyIntel(game, playerName);
    const tick = game.getCurrentTick();
    const threats: { unit: RememberedEnemyUnit; score: number }[] = [];

    for (const u of state.mobileUnits.values()) {
        if (tick - u.lastSeenTick > 45) continue;
        if (u.name === "DOG" || u.name === "ADOG") continue;
        const isSpiderOrBomb = u.name === "DRON" || u.name === "TERROR";
        const isArmed = isSpiderOrBomb || Boolean(u.rules?.primary || u.rules?.secondary);
        if (!isArmed) continue;

        const pos = new Vector2(u.tile.rx, u.tile.ry);
        const dist = pos.distanceTo(targetPt);
        if (dist <= directRadius) {
            threats.push({ unit: u, score: 200 - dist * 4 + (isSpiderOrBomb ? 120 : 0) });
            continue;
        }
        if (dist <= approachRadius) {
            const check = isVectorHeadingToward(pos, u.vx, u.vy, targetPt, approachRadius, corridorRadius, 0.032);
            if (check.approaching) {
                threats.push({
                    unit: u,
                    score: 130 + check.closingSpeed * 120 - check.closestApproach * 3 - dist * 1.5 + (isSpiderOrBomb ? 120 : 0),
                });
            }
        }
    }

    threats.sort((a, b) => b.score - a.score || a.unit.id - b.unit.id);
    return threats.map((t) => t.unit);
}

/**
 * Count remembered unseen enemy armor/defenses (under shroud or gap generator)
 * so the AI never hallucinates `enemyArmor = 0` right after enemies retreat into shroud.
 */
export function getRememberedUnseenEnemyCounts(game: GameApi, playerName: string): {
    unseenVehicles: number;
    unseenDefences: number;
    unseenAircraft: number;
    buildings: RememberedEnemyBuilding[];
} {
    const state = updateEnemyIntel(game, playerName);
    const tick = game.getCurrentTick();
    let unseenVehicles = 0;
    let unseenDefences = 0;
    let unseenAircraft = 0;

    for (const b of state.buildings.values()) {
        if (b.lastSeenTick < tick && b.isArmedDefense) {
            unseenDefences++;
        }
    }
    for (const u of state.mobileUnits.values()) {
        if (u.lastSeenTick < tick) {
            if (u.type === ObjectType.Aircraft || u.rules.movementZone === MovementZone.Fly || u.zone === ZoneType.Air) {
                unseenAircraft++;
            } else if (u.type === ObjectType.Vehicle || u.rules.type === ObjectType.Vehicle) {
                unseenVehicles++;
            }
        }
    }
    return {
        unseenVehicles,
        unseenDefences,
        unseenAircraft,
        buildings: [...state.buildings.values()],
    };
}

export function getKnownEnemyBuildings(game: GameApi, playerName: string): RememberedEnemyBuilding[] {
    return [...updateEnemyIntel(game, playerName).buildings.values()].sort((a, b) => a.id - b.id);
}
