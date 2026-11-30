import { estimatedCombatWeapons, isObservedLivingUnit } from "./observedUnit";
import { GameApi, MovementZone, ObjectType, TechnoRules, Tile, UnitData, Vector2, ZoneType } from "../../../game-api";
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
}

interface PlayerIntelState {
    lastUpdatedTick: number;
    buildings: Map<number, RememberedEnemyBuilding>;
    mobileUnits: Map<number, RememberedEnemyUnit>;
}

const intelByGame = new WeakMap<GameApi, Map<string, PlayerIntelState>>();

// Mobile unit memory decays after 750 ticks (~50s) if unseen in shroud/gap
const MOBILE_MEMORY_TICKS = 750;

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
 * Refresh legal enemy observations for `playerName` at the current tick.
 * Uses ONLY `game.getVisibleUnits(playerName, "enemy")` and `game.mapApi.isVisibleTile`.
 */
export function updateEnemyIntel(game: GameApi, playerName: string): PlayerIntelState {
    const state = getIntelState(game, playerName);
    const tick = game.getCurrentTick();
    if (state.lastUpdatedTick === tick) {
        return state;
    }
    state.lastUpdatedTick = tick;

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
