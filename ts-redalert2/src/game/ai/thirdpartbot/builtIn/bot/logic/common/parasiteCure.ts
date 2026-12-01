import { GameApi, ObjectType, UnitData, ZoneType } from "../../../game-api";
import { isObservedLivingUnit } from "./observedUnit";
import { isOwnedByNeutral } from "./utils";
import { isSovietCountry } from "../../strategy/basicInfantryBudget";

type VehicleParasiteEntry = {
    hp: number;
    tick: number;
    unexplainedHits: number;
    lastLossTick: number;
    infested: boolean;
};

type PlayerParasiteState = {
    lastScanTick: number;
    everSawEnemyDrone: boolean;
    vehicles: Map<number, VehicleParasiteEntry>;
};

const parasiteWatchByGame = new WeakMap<GameApi, Map<string, PlayerParasiteState>>();

const WATCHED_VEHICLES = new Set([
    "HARV",
    "CMIN",
    "HTNK",
    "MTNK",
    "APOC",
    "SREF",
    "MGTK",
    "FV",
    "HTK",
    "TTNK",
    "TNKD",
]);

/**
 * Legal 1st-tick internal Terror Drone (`DRON`) parasite detector:
 * Once `DRON` jumps inside a friendly vehicle (`ParasiteableTrait.infest`), the spider unspawns from the map
 * while dealing periodic internal ambient ticks (`~25-90` HP) until `< 25%` HP (`canBeCulled` instant-kill!).
 * Detecting unexplained HP drops when zero visible armed enemies are within weapon range identifies
 * `parasiteInfested` vehicles at ~82%-90% HP — 8+ seconds before lethal cull!
 */
export function updateParasiteWatch(game: GameApi, playerName: string): Set<number> {
    const tick = game.getCurrentTick();
    let byPlayer = parasiteWatchByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        parasiteWatchByGame.set(game, byPlayer);
    }
    let state = byPlayer.get(playerName);
    if (!state || tick < state.lastScanTick) {
        state = { lastScanTick: -1, everSawEnemyDrone: false, vehicles: new Map() };
        byPlayer.set(playerName, state);
    }
    if (tick === state.lastScanTick) {
        const res = new Set<number>();
        for (const [id, v] of state.vehicles) {
            if (v.infested) res.add(id);
        }
        return res;
    }
    state.lastScanTick = tick;

    const visibleEnemies = game
        .getVisibleUnits(playerName, "enemy")
        .map((id) => game.getUnitData(id))
        .filter((e): e is UnitData => isObservedLivingUnit(e) && !isOwnedByNeutral(e) && !!e.tile);

    if (visibleEnemies.some((e) => e.name === "DRON")) {
        state.everSawEnemyDrone = true;
    }

    let anySovietOpponent = state.everSawEnemyDrone;
    if (!anySovietOpponent && game.getPlayers) {
        anySovietOpponent = game
            .getPlayers()
            .some(
                (n) =>
                    n !== playerName &&
                    !game.areAlliedPlayers(playerName, n) &&
                    isSovietCountry(game.getPlayerData(n).country?.name),
            );
    }

    if (!anySovietOpponent && !state.everSawEnemyDrone) {
        return new Set<number>();
    }

    const armedEnemies = visibleEnemies.filter(
        (e) =>
            e.name !== "DRON" &&
            (e.rules.isSelectableCombatant || Boolean(e.rules.primary || e.rules.secondary || e.rules.canBeOccupied)),
    );

    const ownVehicles = game
        .getVisibleUnits(playerName, "self", (r) => WATCHED_VEHICLES.has(r.name))
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => !!u && !!u.tile && u.hitPoints > 0 && u.zone !== ZoneType.Air);

    const liveIds = new Set(ownVehicles.map((u) => u.id));
    for (const id of state.vehicles.keys()) {
        if (!liveIds.has(id)) state.vehicles.delete(id);
    }

    const infestedIds = new Set<number>();
    for (const u of ownVehicles) {
        const prev = state.vehicles.get(u.id);
        if (!prev) {
            state.vehicles.set(u.id, {
                hp: u.hitPoints,
                tick,
                unexplainedHits: 0,
                lastLossTick: -Infinity,
                infested: false,
            });
            continue;
        }

        const deltaLoss = prev.hp - u.hitPoints;
        // Healed by Service Depot / Repair IFV / Crate -> parasite is destroyed immediately by engine (`ParasiteableTrait:117`)!
        if (deltaLoss < 0) {
            prev.hp = u.hitPoints;
            prev.tick = tick;
            prev.unexplainedHits = 0;
            prev.infested = false;
            continue;
        }

        if (deltaLoss > 0) {
            const anyExternalAttackerInRange = armedEnemies.some((e) => {
                const maxR =
                    e.zone === ZoneType.Air
                        ? 11
                        : (e.type as any) === ObjectType.Building
                          ? 14.5
                          : e.name === "SREF" || e.name === "V3"
                            ? 12.5
                            : 9.5;
                return (e.tile.rx - u.tile.rx) ** 2 + (e.tile.ry - u.tile.ry) ** 2 <= maxR * maxR;
            });

            if (!anyExternalAttackerInRange && deltaLoss >= 12 && deltaLoss <= 150) {
                const enemyHasDesolator = visibleEnemies.some(
                    (e) => e.name === "DESO" && (e.tile.rx - u.tile.rx) ** 2 + (e.tile.ry - u.tile.ry) ** 2 <= 18 * 18,
                );
                if (!enemyHasDesolator) {
                    prev.unexplainedHits = tick - prev.lastLossTick <= 120 ? prev.unexplainedHits + 1 : 1;
                    prev.lastLossTick = tick;
                    if (
                        (state.everSawEnemyDrone && prev.unexplainedHits >= 1) ||
                        (anySovietOpponent && prev.unexplainedHits >= 2)
                    ) {
                        prev.infested = true;
                    }
                }
            } else if (anyExternalAttackerInRange && !prev.infested) {
                prev.unexplainedHits = 0;
            }
        } else if (prev.infested && tick - prev.lastLossTick > 150) {
            // 150 ticks (`10s`) with zero internal damage -> parasite evicted (e.g. CMIN chrono-teleport)!
            prev.infested = false;
            prev.unexplainedHits = 0;
        }

        prev.hp = u.hitPoints;
        prev.tick = tick;
        if (prev.infested) {
            infestedIds.add(u.id);
        }
    }

    return infestedIds;
}

export function isVehicleParasiteInfested(game: GameApi, playerName: string, unitId: number): boolean {
    return updateParasiteWatch(game, playerName).has(unitId);
}

export function hasActiveParasiteEmergency(game: GameApi, playerName: string): boolean {
    return updateParasiteWatch(game, playerName).size > 0;
}
