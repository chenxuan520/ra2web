import { isObservedLivingUnit } from "../../common/observedUnit";
import { ObjectType, OrderType, SpeedType, Tile, UnitData, Vector2 } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger } from "../../common/utils";
import { Mission, MissionAction, noop, releaseUnits, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { issueBrutalScoutOrder } from "../../common/brutalScoutMicro";
import { estimatedDefenseRange, isArmedEnemyStructure } from "../../common/enemyIntel";
import { getCombatWeapon } from "./squads/tacticalTargeting";

const RING_RADII = [16, 26];
const RING_DIRS: readonly [number, number][] = [
    [1, 0], [0, 1], [-1, 0], [0, -1],
    [1, 1], [-1, 1], [-1, -1], [1, -1],
];
const WAYPOINT_TIMEOUT = 210;
const RESOURCE_FRONTIER_RADIUS = 11;
const HOME_ORE_SEARCH_END = 3000;
const MAX_HOME_SCOUT_POINTS = 6;
const HOME_SCOUT_STALL_TICKS = 72;
const HOME_SCOUT_RETRY_TICKS = 90;
const MAX_HOME_SCOUT_PATHS = 8;

type HomeScoutPoint = {
    point: Vector2;
    unknownTiles: Tile[];
    startedAt: number;
    progressedAt: number;
    closestDistance: number;
};

function otherSpocketsCloser(pt: Vector2, dSelf: number, otherSpawns: Vector2[]): boolean {
    return otherSpawns.every((sp) => dSelf <= pt.distanceTo(sp) * 0.92);
}

/**
 * Immediate home-perimeter scout & anti-scout sentinel:
 * 1. Trains a dog as the barracks opens to reveal nearby ore, gems, and oil derricks.
 * 2. Once the home perimeter is revealed, guards the base entrance / rally point to kill enemy scout dogs,
 *    engineers, and spies.
 */
export class PerimeterScoutMission extends Mission {
    private waypoints: Vector2[] | null = null;
    private currentWaypoint?: Vector2;
    private waypointStartedAt = 0;
    private lastCommandAt = -Infinity;
    private recruitsReceived = 0;
    private hadDog = false;
    private homeScoutPoint?: HomeScoutPoint;
    private triedHomeScoutPoints = new Set<string>();
    private homeGemsFound = false;
    private nextHomeScoutSearchAt = 0;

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
                if (game.mapApi.getTile(rx, ry)) pts.push(new Vector2(rx, ry));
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

    private resourceFrontierBonus(context: MissionContext, point: Vector2): number {
        const { game, player } = context;
        const radius = RESOURCE_FRONTIER_RADIUS;
        const tiles = game.mapApi.getTilesInRect({ x: point.x - radius, y: point.y - radius,
            width: 2 * radius + 1, height: 2 * radius + 1 });
        let bonus = 0;
        for (const tile of tiles) {
            const distanceSq = (tile.rx - point.x) ** 2 + (tile.ry - point.y) ** 2;
            if (distanceSq >= radius ** 2 || !game.mapApi.isVisibleTile(tile, player.name)) continue;
            const resources = game.mapApi.getTileResourceData(tile);
            const weight = resources?.gems ? 6 : resources?.ore ? 4 : 0;
            bonus = Math.max(bonus, weight * (1 - distanceSq / radius ** 2));
        }
        return bonus;
    }

    private pickHomeScoutPoint(context: MissionContext, dog: UnitData, home: Vector2, origin: Vector2): HomeScoutPoint | undefined {
        const { game, player } = context;
        const map = game.mapApi;
        const sight = dog.sight ?? dog.rules.sight;
        if (!(sight > 1) || !map.findPath || !map.isPassableTile) return undefined;

        const homeRadius = RING_RADII[1] + Math.ceil(sight);
        const visibleTiles = (map.getTilesInRect({ x: home.x - homeRadius, y: home.y - homeRadius,
            width: 2 * homeRadius + 1, height: 2 * homeRadius + 1 }) as Tile[]).filter(tile =>
            (tile.rx - home.x) ** 2 + (tile.ry - home.y) ** 2 <= homeRadius ** 2 && map.isVisibleTile(tile, player.name));
        const ore: Tile[] = [];
        for (const tile of visibleTiles) {
            const resource = map.getTileResourceData(tile);
            if (resource?.gems > 0) {
                this.homeGemsFound = true;
                return undefined;
            }
            if (resource?.ore > 0) ore.push(tile);
        }
        if (!ore.length) return undefined;

        const hazards = game.getVisibleUnits(player.name, "enemy").map(id => game.getUnitData(id))
            .filter(isObservedLivingUnit).flatMap(enemy => {
                const range = isArmedEnemyStructure(enemy) ? estimatedDefenseRange(enemy, game) : getCombatWeapon(enemy, dog, false, game)?.range;
                return range ? [{ tile: enemy.tile, radiusSq: (range + 3) ** 2 }] : [];
            });
        const isSafe = (tile: Tile) => !hazards.some(({ tile: hazard, radiusSq }) =>
            (tile.rx - hazard.rx) ** 2 + (tile.ry - hazard.ry) ** 2 <= radiusSq);
        const speed = dog.rules.speedType ?? SpeedType.Foot;
        const offsets = [sight / 2, sight - 0.5].flatMap(radius => RING_DIRS.map(([dx, dy]) => {
            const distance = radius / Math.hypot(dx, dy);
            return [Math.round(dx * distance), Math.round(dy * distance)];
        }));
        const sites = visibleTiles.flatMap(tile => {
            const point = new Vector2(tile.rx, tile.ry);
            const distance = point.distanceTo(origin);
            if (distance < 2 || distance > 2 * sight || this.triedHomeScoutPoints.has(`${tile.rx},${tile.ry}`) ||
                !ore.some(resource => (tile.rx - resource.rx) ** 2 + (tile.ry - resource.ry) ** 2 <= sight ** 2) ||
                !isSafe(tile) || !map.isPassableTile(tile, speed, false, true)) return [];
            const unknownTiles: Tile[] = [];
            for (const [dx, dy] of offsets) {
                if (dx ** 2 + dy ** 2 > sight ** 2) continue;
                const unknown = map.getTile(tile.rx + dx, tile.ry + dy);
                if (unknown && !map.isVisibleTile(unknown, player.name) && !unknownTiles.includes(unknown)) unknownTiles.push(unknown);
            }
            // Higher observed ground can reveal over a ledge. Unseen heights are never scored.
            const gain = unknownTiles.length + Math.max(0, tile.z - dog.tile.z) * 3 - distance / 4;
            return unknownTiles.length ? [{ tile, point, distance, unknownTiles, gain }] : [];
        }).sort((a, b) => b.gain - a.gain || a.distance - b.distance || a.point.x - b.point.x || a.point.y - b.point.y);

        const canUse = (node: { tile: Tile }) => map.isVisibleTile(node.tile, player.name) && isSafe(node.tile);
        for (const site of sites.slice(0, MAX_HOME_SCOUT_PATHS)) {
            const path = map.findPath(speed, { tile: dog.tile, onBridge: !!dog.onBridge }, { tile: site.tile, onBridge: false },
                { bestEffort: false, maxExpandedNodes: 256, excludeNodes: (node: { tile: Tile }) => !canUse(node) });
            if (path.length > 3 * sight || !path.every(canUse) ||
                !path.some(node => node.tile.rx === site.point.x && node.tile.ry === site.point.y)) continue;
            const tick = game.getCurrentTick();
            this.triedHomeScoutPoints.add(`${site.point.x},${site.point.y}`);
            return { point: site.point, unknownTiles: site.unknownTiles, startedAt: tick, progressedAt: tick, closestDistance: site.distance };
        }
        return undefined;
    }

    private scoutHomeOre(context: MissionContext, dog: UnitData, home: Vector2, tick: number): boolean {
        const origin = new Vector2(dog.tile.rx, dog.tile.ry);
        const current = this.homeScoutPoint;
        if (current) {
            const distance = origin.distanceTo(current.point);
            if (distance < current.closestDistance) {
                current.closestDistance = distance;
                current.progressedAt = tick;
            }
            const revealed = current.unknownTiles.some(tile => context.game.mapApi.isVisibleTile(tile, context.player.name));
            if (revealed || distance <= 1 || tick - current.progressedAt >= HOME_SCOUT_STALL_TICKS || tick - current.startedAt > WAYPOINT_TIMEOUT) {
                this.homeScoutPoint = undefined;
            }
        }
        if (!this.homeScoutPoint && !this.currentWaypoint && !this.homeGemsFound && tick < HOME_ORE_SEARCH_END &&
            tick >= this.nextHomeScoutSearchAt &&
            this.triedHomeScoutPoints.size < MAX_HOME_SCOUT_POINTS) {
            this.homeScoutPoint = this.pickHomeScoutPoint(context, dog, home, origin);
            if (!this.homeScoutPoint) this.nextHomeScoutSearchAt = tick + HOME_SCOUT_RETRY_TICKS;
        }
        if (!this.homeScoutPoint) return false;
        issueBrutalScoutOrder(context, dog, this.homeScoutPoint.point);
        return true;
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

        this.waypoints ??= this.buildWaypoints(context);
        const isUnrevealed = (point: Vector2) => {
            const tile = game.mapApi.getTile(point.x, point.y);
            return !!tile && !game.mapApi.isVisibleTile(tile, player.name);
        };
        const waypoint = this.currentWaypoint;
        if (waypoint && (!isUnrevealed(waypoint) || (dogs.length > 0 && tick - this.waypointStartedAt > WAYPOINT_TIMEOUT))) {
            this.waypoints = this.waypoints.filter(point => point !== waypoint);
            this.currentWaypoint = undefined;
        }

        if (dogs.length === 0) {
            if (this.recruitsReceived >= 1) return noop();
            if (tick > 2400 || !this.waypoints.some(isUnrevealed)) return noop();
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

        if (this.scoutHomeOre(context, dog, playerData.startLocation, tick)) return noop();

        if (!this.currentWaypoint) {
            this.waypoints = this.waypoints.filter(isUnrevealed);
            const origin = new Vector2(dog.tile.rx, dog.tile.ry);
            const ranked = this.waypoints.map(point => {
                const distance = origin.distanceTo(point);
                return { point, distance, cost: distance - this.resourceFrontierBonus(context, point) };
            });
            ranked.sort((a, b) => a.cost - b.cost || a.distance - b.distance || a.point.x - b.point.x || a.point.y - b.point.y);
            this.currentWaypoint = ranked[0]?.point;
            this.waypointStartedAt = tick;
        }
        if (this.currentWaypoint) {
            issueBrutalScoutOrder(context, dog, this.currentWaypoint);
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
