import { isObservedLivingUnit } from "../../common/observedUnit";
import { ObjectType, OrderType, SpeedType, UnitData, Vector2 } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger } from "../../common/utils";
import { Mission, MissionAction, noop, releaseUnits, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { issueBrutalScoutOrder } from "../../common/brutalScoutMicro";

const RING_RADII = [16, 26];
const RING_DIRS: readonly [number, number][] = [
    [1, 0], [0, 1], [-1, 0], [0, -1],
    [1, 1], [-1, 1], [-1, -1], [1, -1],
];

function otherSpocketsCloser(pt: Vector2, dSelf: number, otherSpawns: Vector2[]): boolean {
    return otherSpawns.every((sp) => dSelf <= pt.distanceTo(sp) * 0.92);
}

/**
 * Immediate home-perimeter scout & anti-scout sentinel:
 * 1. As soon as Barracks completes, trains 1 dog at high priority to sweep shrouded tiles within 16-26 tiles
 *    of startLocation — revealing home Gem patches, nearby second Ore patches, and neutral Oil Derricks
 *    before the first Refinery even finishes building!
 * 2. Once the home perimeter is revealed, guards the base entrance / rally point to kill enemy scout dogs,
 *    engineers, and spies.
 */
export class PerimeterScoutMission extends Mission {
    private waypoints: Vector2[] | null = null;
    private currentIndex = 0;
    private waypointStartedAt = 0;
    private lastCommandAt = -Infinity;
    private recruitsReceived = 0;
    private hadDog = false;

    constructor(logger: DebugLogger) {
        super("perimeterScout", logger);
    }

    getPriority(): number {
        return 88;
    }

    getGlobalDebugText(): string {
        return "home perimeter scout & anti-spy guard";
    }

    private buildWaypoints(context: MissionContext): Vector2[] {
        const { game, player } = context;
        const start = game.getPlayerData(player.name).startLocation;
        const pts: Vector2[] = [];
        for (const r of RING_RADII) {
            for (const [dx, dy] of RING_DIRS) {
                const norm = Math.hypot(dx, dy);
                const rx = Math.round(start.x + (dx / norm) * r);
                const ry = Math.round(start.y + (dy / norm) * r);
                const tile = game.mapApi?.getTile?.(rx, ry);
                if (!tile) continue;
                if (game.mapApi?.isPassableTile && !game.mapApi.isPassableTile(tile, SpeedType.Foot, false, true)) {
                    continue;
                }
                pts.push(new Vector2(rx, ry));
            }
        }

        // Append up to 2 close natural-pocket corners (`<= 38` tiles from startLocation) so nearby natural Oil Derricks
        // (`CAOILD`) & Machine Shops (`CAOUTP`) are unshrouded WITHOUT pulling our sentinel dog far from our ConYard!
        const mapSize = game.mapApi?.getRealMapSize?.();
        if (mapSize && mapSize.width >= 40 && mapSize.height >= 40) {
            const margin = 8;
            const candidates = [
                new Vector2(margin, margin),
                new Vector2(mapSize.width - margin, margin),
                new Vector2(margin, mapSize.height - margin),
                new Vector2(mapSize.width - margin, mapSize.height - margin),
                new Vector2(start.x, margin),
                new Vector2(start.x, mapSize.height - margin),
                new Vector2(margin, start.y),
                new Vector2(mapSize.width - margin, start.y),
            ];
            const otherSpawns = (game.mapApi?.getStartingLocations?.() ?? []).filter(
                (sp) => sp.distanceTo(start) > 8,
            );
            const nearPockets = candidates
                .filter((pt) => {
                    const dSelf = pt.distanceTo(start);
                    if (dSelf < 24 || dSelf > 38) return false;
                    return otherSpocketsCloser(pt, dSelf, otherSpawns);
                })
                .sort((a, b) => a.distanceTo(start) - b.distanceTo(start))
                .slice(0, 2);

            for (const raw of nearPockets) {
                for (let r = 0; r <= 4; r++) {
                    let placed = false;
                    for (let dx = -r; dx <= r && !placed; dx++) {
                        for (let dy = -r; dy <= r && !placed; dy++) {
                            const t = game.mapApi?.getTile?.(Math.round(raw.x + dx), Math.round(raw.y + dy));
                            if (t && (!game.mapApi?.isPassableTile || game.mapApi.isPassableTile(t, SpeedType.Foot, false, true))) {
                                pts.push(new Vector2(t.rx, t.ry));
                                placed = true;
                            }
                        }
                    }
                    if (placed) break;
                }
            }
        }
        return pts;
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return noop();
        const { game, player, matchAwareness } = context;
        const tick = game.getCurrentTick();
        const playerData = game.getPlayerData(player.name);

        const dogs = this.getUnitsOfTypes(game, "DOG", "ADOG").filter((u) => u.hitPoints > 0 && !u.isWarpedOut);
        if (dogs.length > 1) {
            return releaseUnits(dogs.slice(1).map((d) => d.id));
        }

        if (dogs.length > 0 && !this.hadDog) {
            this.hadDog = true;
            this.recruitsReceived++;
        } else if (dogs.length === 0 && this.hadDog) {
            this.hadDog = false;
        }

        if (!this.waypoints) {
            this.waypoints = this.buildWaypoints(context);
            this.waypointStartedAt = tick;
        }

        // Advance past already-visible or timed-out perimeter waypoints
        while (this.currentIndex < this.waypoints.length) {
            const wp = this.waypoints[this.currentIndex];
            const tile = game.mapApi?.getTile?.(wp.x, wp.y);
            const visible = !tile || (game.mapApi?.isVisibleTile ? game.mapApi.isVisibleTile(tile, player.name) : true);
            const timedOut = dogs.length > 0 && tick - this.waypointStartedAt > 210;
            if (visible || timedOut) {
                this.currentIndex++;
                this.waypointStartedAt = tick;
            } else {
                break;
            }
        }

        const perimeterRemaining = this.currentIndex < this.waypoints.length;

        if (dogs.length === 0) {
            if (this.recruitsReceived >= 1) return noop();
            if (!perimeterRemaining || tick > 2400) return noop();
            const existingDogs = game.getVisibleUnits(player.name, "self", (r) => r.name === "DOG" || r.name === "ADOG").length;
            if (existingDogs >= 2) return noop();
            const available = player.production.getAvailableObjects();
            const dogRule = available.find((r) => r.name === "DOG" || r.name === "ADOG");
            if (!dogRule) return noop();
            return requestUnits({ [dogRule.name]: 88 });
        }

        const dog = dogs[0];
        if (tick < this.lastCommandAt + 18) return noop();
        this.lastCommandAt = tick;

        if (perimeterRemaining) {
            const target = this.waypoints[this.currentIndex];
            issueBrutalScoutOrder(context, dog, target);
            return noop();
        }

        // Perimeter revealed: act as anti-heist ConYard bodyguard & anti-engineer / anti-spy sentinel
        const start = playerData.startLocation;
        const rally = matchAwareness.getMainRallyPoint();
        const conYardId = game.getVisibleUnits(player.name, "self", (r) => r.constructionYard)[0];
        const conYard = conYardId !== undefined ? game.getUnitData(conYardId) : undefined;
        const yardPos = conYard?.tile ? new Vector2(conYard.tile.rx + 1, conYard.tile.ry + 1) : start;

        const visibleHostiles = game
            .getVisibleUnits(player.name, "enemy")
            .map((id) => game.getUnitData(id))
            .filter((e): e is UnitData => isObservedLivingUnit(e));

        const intruder = visibleHostiles
            .filter((e) => {
                if ((e.type as any) !== ObjectType.Infantry) return false;
                if (e.zone !== undefined && (e.zone as any) !== 0) return false;
                const p = new Vector2(e.tile.rx, e.tile.ry);
                return p.distanceTo(yardPos) <= 28 || p.distanceTo(start) <= 26 || p.distanceTo(rally) <= 16;
            })
            .sort((a, b) => {
                const aUrgent = ["ENGINEER", "SENGINEER", "SPY"].includes(a.name) ? 0 : 1;
                const bUrgent = ["ENGINEER", "SENGINEER", "SPY"].includes(b.name) ? 0 : 1;
                if (aUrgent !== bUrgent) return aUrgent - bUrgent;
                return (
                    new Vector2(a.tile.rx, a.tile.ry).distanceTo(new Vector2(dog.tile.rx, dog.tile.ry)) -
                        new Vector2(b.tile.rx, b.tile.ry).distanceTo(new Vector2(dog.tile.rx, dog.tile.ry)) ||
                    a.id - b.id
                );
            })[0];

        const incomingEnemyTransport = visibleHostiles
            .filter((e) => (e.name === "FV" || e.name === "HTK") && new Vector2(e.tile.rx, e.tile.ry).distanceTo(yardPos) <= 22)
            .sort((a, b) => new Vector2(a.tile.rx, a.tile.ry).distanceTo(yardPos) - new Vector2(b.tile.rx, b.tile.ry).distanceTo(yardPos))[0];

        if (intruder) {
            player.actions.orderUnits([dog.id], OrderType.Attack, intruder.id);
        } else if (incomingEnemyTransport) {
            // Shadow our Construction Yard closely so the moment an enemy Engineer unloads, our dog bites it in < 10 ticks!
            const dogPos = new Vector2(dog.tile.rx, dog.tile.ry);
            if (dogPos.distanceTo(yardPos) > 3) {
                player.actions.orderUnits([dog.id], OrderType.Move, yardPos.x, yardPos.y);
            }
        } else {
            const guardPost = yardPos.clone().add(rally.clone().sub(yardPos).multiplyScalar(0.35));
            guardPost.set(Math.round(guardPost.x), Math.round(guardPost.y));
            const dogPos = new Vector2(dog.tile.rx, dog.tile.ry);
            if (dogPos.distanceTo(guardPost) > 4) {
                issueBrutalScoutOrder(context, dog, guardPost);
            } else if (!dog.isIdle) {
                player.actions.orderUnits([dog.id], OrderType.Stop);
            }
        }
        return noop();
    }
}

export function ensurePerimeterScout(context: SupabotContext, missions: MissionController, logger: DebugLogger): void {
    if (context.difficulty === "brutal") {
        missions.addMission(new PerimeterScoutMission(logger));
    }
}
