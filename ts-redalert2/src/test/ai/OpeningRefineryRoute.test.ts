import { expect, test } from "bun:test";
import { getBrutalRefineryPlacement } from "@/game/ai/thirdpartbot/builtIn/bot/logic/building/baseStretchPlacement";
import { BaseBuildingMission } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/baseBuildingMission";
import { MissionContext } from "@/game/ai/thirdpartbot/builtIn/bot/logic/common/context";
import { GameApi, ObjectType, PlayerData, QueueStatus, QueueType, SpeedType, TechnoRules, Tile, Vector2 } from "@/game/ai/thirdpartbot/builtIn/game-api";

type Node = { tile: Tile; onBridge: boolean };

function opening({ wall = true, pathApi = true, tie = false } = {}) {
    const tile = (rx: number, ry: number): Tile => ({ rx, ry, id: `${rx},${ry}`, z: 0 }) as Tile;
    const incumbent = tile(16, 10);
    const alternative = tie ? tile(14, 15) : tile(13, 15);
    const mine = tile(21, 14);
    const candidates = [incumbent, alternative];
    const visible = new Set<string>();
    const occupied = new Set<string>();
    const unavailableSites = new Set<string>();
    const unavailablePaths = new Set<string>();
    const hidden = new Set<string>();
    const paths: [string, string][] = [];
    const steps: number[] = [];
    const refineryRules = { name: "NAREFN", type: ObjectType.Building, adjacent: 26, refinery: true, freeUnit: "HARV", cost: 2000 } as TechnoRules;
    const yard = { tile: tile(5, 7), foundation: { width: 3, height: 3 }, rules: { type: ObjectType.Building, baseNormal: true } };
    const player = { name: "bot", startLocation: new Vector2(5, 7), country: { name: "Russians" } } as PlayerData;
    const passable = (point: Tile) => !wall || point.ry !== 13 || point.rx < 14 || point.rx > 23;
    const getTile = (x: number, y: number) => x >= 0 && y >= 0 && x < 40 && y < 32 ? tile(x, y) : undefined;

    const findPath = (speed: SpeedType, from: Node, to: Node, options: {
        bestEffort: boolean; maxExpandedNodes: number; excludeNodes: (node: Node) => boolean;
    }) => {
        expect(speed).toBe(SpeedType.Track);
        expect(options.bestEffort).toBe(false);
        expect(options.maxExpandedNodes).toBeLessThanOrEqual(96);
        paths.push([from.tile.id, to.tile.id]);
        if (unavailablePaths.has(`${from.tile.id}>${to.tile.id}`)) return [];
        const pending = [from];
        const previous = new Map<string, Node | undefined>([[from.tile.id, undefined]]);
        for (let position = 0; position < pending.length; position++) {
            const node = pending[position];
            if (node.tile.id === to.tile.id) {
                const result: Node[] = [];
                for (let cursor: Node | undefined = node; cursor; cursor = previous.get(cursor.tile.id)) result.push(cursor);
                steps.push(result.length - 1);
                return result;
            }
            for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                const next = getTile(node.tile.rx + dx, node.tile.ry + dy);
                if (!next || previous.has(next.id) || !passable(next)) continue;
                const nextNode = { tile: next, onBridge: false };
                if (options.excludeNodes(nextNode)) continue;
                previous.set(next.id, node);
                pending.push(nextNode);
            }
        }
        return [];
    };

    const game = {
        getCurrentTick: () => 1875,
        getPlayerData: () => player,
        getVisibleUnits: (_: string, relation: string, filter: (rules: object) => boolean) =>
            relation === "self" && filter(yard.rules) ? [0] : [],
        getGameObjectData: (id: number) => id === 0 ? yard : { rules: { type: ObjectType.Overlay } },
        getUnitData: () => yard,
        getBuildingPlacementData: () => ({ foundation: { width: 4, height: 3 } }),
        canPlaceBuilding: (_: string, _name: string, candidate: Tile) => !unavailableSites.has(candidate.id),
        mapApi: {
            getAllTilesResourceData: () => [{ tile: mine, ore: 15, gems: 0 }],
            getTile,
            isVisibleTile: (point: Tile) => {
                visible.add(point.id);
                return !hidden.has(point.id);
            },
            isPassableTile: passable,
            hasBridgeOnTile: () => false,
            getObjectsOnTile: (point: Tile) => {
                expect(visible.has(point.id)).toBe(true);
                return occupied.has(point.id) ? [1] : [];
            },
            getRealMapSize: () => ({ width: 40, height: 32 }),
            getTilesInRect: ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
                candidates.filter(point => point.rx >= x && point.ry >= y && point.rx < x + width && point.ry < y + height),
            findPath: pathApi ? findPath : undefined,
        },
    } as unknown as GameApi;
    const mission = new BaseBuildingMission(QueueType.Structures, () => {});
    return { incumbent, alternative, hidden, occupied, paths, steps, unavailableSites, unavailablePaths,
        place: (rules = refineryRules) => getBrutalRefineryPlacement(game, player, rules, undefined, true),
        propose: (status: QueueStatus) => mission.onAiUpdate({ game, difficulty: "brutal",
            matchAwareness: { getThreatCache: () => null }, player: { name: player.name, production: {
                getAvailableObjects: () => [refineryRules], getQueueData: () => ({ status, items: [{ rules: refineryRules }] }),
            } },
        } as unknown as MissionContext),
    };
}

test("the first Soviet refinery can use a legal shorter War Miner round trip", () => {
    const site = opening();
    expect(site.place()).toEqual(site.alternative);
    expect(site.paths).toEqual([["15,10", "21,14"], ["21,14", "20,11"], ["12,15", "21,14"], ["21,14", "17,16"]]);
    expect(site.steps).toEqual([14, 10, 10, 6]);
});

test("unknown spawn or return routes keep the existing first refinery placement", () => {
    const hiddenSpawn = opening();
    hiddenSpawn.hidden.add("15,10");
    expect(hiddenSpawn.place()).toEqual(hiddenSpawn.incumbent);
    expect(hiddenSpawn.paths).toHaveLength(0);

    const missingPathApi = opening({ pathApi: false });
    expect(missingPathApi.place()).toEqual(missingPathApi.incumbent);
    expect(missingPathApi.paths).toHaveLength(0);

    const missingReturn = opening();
    missingReturn.unavailablePaths.add("21,14>17,16");
    expect(missingReturn.place()).toEqual(missingReturn.incumbent);
    expect(missingReturn.paths).toHaveLength(4);
});

test("a route tie keeps the original site, and alternatives still need legal placement", () => {
    const tie = opening({ wall: false, tie: true });
    expect(tie.place()).toEqual(tie.incumbent);
    expect(tie.steps).toEqual([10, 4, 9, 5]);

    const blocked = opening();
    blocked.unavailableSites.add(blocked.alternative.id);
    expect(blocked.place()).toEqual(blocked.incumbent);
    expect(blocked.paths).toHaveLength(2);
});

test("an overlay on the predicted spawn or an Allied Chrono Miner preserves the geometric result", () => {
    const blocked = opening();
    blocked.occupied.add("12,15");
    expect(blocked.place()).toEqual(blocked.incumbent);
    expect(blocked.paths).toHaveLength(2);

    const allied = opening();
    expect(allied.place({ name: "GAREFN", type: ObjectType.Building, adjacent: 26, freeUnit: "CMIN" } as TechnoRules))
        .toEqual(allied.incumbent);
    expect(allied.paths).toHaveLength(0);
});

test("the building mission only searches the first route for the ready structure", () => {
    const site = opening();
    expect(site.propose(QueueStatus.Active)).toMatchObject({ type: "buildStructureAtLocation", rx: 16, ry: 10 });
    expect(site.paths).toHaveLength(0);
    expect(site.propose(QueueStatus.Ready)).toMatchObject({ type: "buildStructureAtLocation", rx: 13, ry: 15 });
    expect(site.paths).toHaveLength(4);
});
