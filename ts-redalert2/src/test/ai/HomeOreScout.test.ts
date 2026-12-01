import { expect, mock, test } from "bun:test";
import { ObjectType, OrderType, SpeedType, Vector2 } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { PerimeterScoutMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/perimeterScoutMission";

function homeOreFrontier() {
    const tile = (rx: number, ry: number, z = 2) => ({ id: `${rx},${ry}`, rx, ry, z });
    const start = tile(50, 50);
    const low = tile(53, 50);
    const high = tile(56, 50, 5);
    const ore = tile(54, 50);
    const lowUnknown = tile(59, 50);
    const highUnknown = tile(62, 50);
    const ring = tile(66, 50);
    const tiles = [start, low, high, ore, lowUnknown, highUnknown, ring];
    const seen = new Set([start, low, high, ore]);
    const resources = new Map([[ore, { ore: 20, gems: 0 }]]);
    const player = { name: "bot", startLocation: new Vector2(start.rx, start.ry) };
    const dog = { id: 1, name: "ADOG", type: ObjectType.Infantry, hitPoints: 100, tile: start, sight: 6,
        rules: { sight: 9, speedType: SpeedType.Foot } };
    const orders = mock(() => {});
    const observations = mock((point: ReturnType<typeof tile>) => {
        if (!seen.has(point)) throw new Error("Resource reading on hidden terrain");
        return resources.get(point);
    });
    const hiddenPaths = new Set<string>();
    const enemies = new Map<number, object>();
    let tick = 0;
    const game = {
        getCurrentTick: () => tick,
        getPlayerData: () => player,
        getUnitData: (id: number) => id === dog.id ? dog : enemies.get(id),
        getVisibleUnits: (_name: string, relation: string) => relation === "enemy" ? [...enemies.keys()] : [],
        mapApi: {
            getTile: (x: number, y: number) => tiles.find(t => t.rx === x && t.ry === y),
            getTilesInRect: ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
                tiles.filter(t => t.rx >= x && t.ry >= y && t.rx < x + width && t.ry < y + height),
            isVisibleTile: (tile: ReturnType<typeof tile>) => seen.has(tile),
            isPassableTile: (tile: ReturnType<typeof tile>) => {
                if (!seen.has(tile)) throw new Error("Passability check on hidden terrain");
                return tile === low || tile === high;
            },
            getTileResourceData: observations,
            findPath: (_speed: number, from: { tile: ReturnType<typeof tile> }, to: { tile: ReturnType<typeof tile> }) =>
                hiddenPaths.has(to.tile.id) ? [from, { tile: highUnknown }, to] : [from, to],
        },
    };
    const mission = new PerimeterScoutMission(() => {});
    mission.addUnit(dog.id);
    const context = { difficulty: "brutal", game, matchAwareness: { getMainRallyPoint: () => new Vector2(53, 50) },
        player: { name: player.name, actions: { orderUnits: orders } } };

    return { dog, low, high, lowUnknown, highUnknown, ring, seen, resources, orders, observations, hiddenPaths, enemies,
        at(value: number) { tick = value; return mission._onAiUpdate(context as any); } };
}

test("scouts a known higher foothold beside visible ore before exploring the generic ring", () => {
    const s = homeOreFrontier();
    s.at(0);
    expect(s.orders).toHaveBeenLastCalledWith([1], OrderType.Move, s.high.rx, s.high.ry);
    expect(s.observations).not.toHaveBeenCalledWith(s.highUnknown);
});

test("uses the dog's current sight and visible routes only", () => {
    const hiddenRoute = homeOreFrontier();
    hiddenRoute.hiddenPaths.add(hiddenRoute.high.id);
    hiddenRoute.at(0);
    expect(hiddenRoute.orders).toHaveBeenLastCalledWith([1], OrderType.Move, hiddenRoute.low.rx, hiddenRoute.low.ry);

    const shortSight = homeOreFrontier();
    shortSight.dog.sight = 3;
    shortSight.seen.add(shortSight.lowUnknown);
    shortSight.at(0);
    expect(shortSight.orders).toHaveBeenLastCalledWith([1], OrderType.Move, shortSight.ring.rx, shortSight.ring.ry);
});

test("abandons a failed foothold after the scout stops making progress", () => {
    const s = homeOreFrontier();
    s.at(0);
    s.at(54);
    expect(s.orders).toHaveBeenLastCalledWith([1], OrderType.Move, s.high.rx, s.high.ry);
    s.at(72);
    expect(s.orders).toHaveBeenLastCalledWith([1], OrderType.Move, s.low.rx, s.low.ry);
    s.at(144);
    expect(s.orders).toHaveBeenLastCalledWith([1], OrderType.Move, s.ring.rx, s.ring.ry);
});

test("ends the local search after revealing gems and continues the ring", () => {
    const s = homeOreFrontier();
    s.at(0);
    s.seen.add(s.highUnknown);
    s.resources.set(s.highUnknown, { ore: 0, gems: 20 });
    s.at(18);
    expect(s.orders).toHaveBeenLastCalledWith([1], OrderType.Move, s.ring.rx, s.ring.ry);
});

test("avoids an observed armed position while choosing a foothold", () => {
    const s = homeOreFrontier();
    s.enemies.set(2, { id: 2, name: "guard post", type: ObjectType.Building, tile: { rx: 65, ry: 50 },
        rules: { type: ObjectType.Building, canBeOccupied: true } });
    s.at(0);
    expect(s.orders).toHaveBeenLastCalledWith([1], OrderType.Move, s.low.rx, s.low.ry);
});
