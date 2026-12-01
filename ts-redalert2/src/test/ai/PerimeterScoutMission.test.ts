import { expect, mock, test } from "bun:test";
import { ObjectType, OrderType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { PerimeterScoutMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/perimeterScoutMission";

function scoutScenario(difficulty: "normal" | "brutal" = "brutal") {
    const east = { rx: 66, ry: 50 };
    const north = { rx: 50, ry: 66 };
    const tiles = [east, north];
    const seen = new Set<object>();
    const resources = new Map<object, { ore?: number; gems?: number }>();
    const dog = { id: 1, name: "ADOG", hitPoints: 100, type: ObjectType.Infantry, tile: { rx: 50, ry: 50 }, rules: {} };
    const enemies = new Map<number, object>();
    const orderUnits = mock(() => {});
    const readResources = mock((tile: object) => {
        if (!seen.has(tile)) throw new Error("Cannot inspect hidden resources");
        return resources.get(tile);
    });
    let tick = 0;
    const game = {
        getCurrentTick: () => tick,
        getPlayerData: () => ({ startLocation: new Vector2(50, 50) }),
        getUnitData: (id: number) => id === dog.id ? dog : enemies.get(id),
        getVisibleUnits: (_name: string, relation: string) => relation === "enemy" ? [...enemies.keys()] : [],
        mapApi: {
            getTile: (x: number, y: number) => tiles.find(tile => tile.rx === x && tile.ry === y),
            isVisibleTile: (tile: object) => seen.has(tile),
            getTilesInRect: ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
                tiles.filter(tile => tile.rx >= x && tile.ry >= y && tile.rx < x + width && tile.ry < y + height),
            getTileResourceData: readResources,
        },
    };
    const mission = new PerimeterScoutMission(() => {});
    const context = { difficulty, game, matchAwareness: { getMainRallyPoint: () => new Vector2(53, 50) },
        player: { name: "bot", actions: { orderUnits }, production: { getAvailableObjects: () => [{ name: "ADOG" }] } } };
    return { dog, east, north, seen, enemies, orderUnits, readResources,
        assignDog: () => mission.addUnit(dog.id),
        addResources(x: number, y: number, resource: { ore?: number; gems?: number }, visible: boolean) {
            const tile = { rx: x, ry: y };
            tiles.push(tile);
            resources.set(tile, resource);
            if (visible) seen.add(tile);
            return tile;
        },
        run(value: number) { tick = value; return mission._onAiUpdate(context as any); },
    };
}

test("chooses the closest shrouded point using the scout's location and stable coordinate ties", () => {
    const near = scoutScenario();
    near.assignDog();
    near.dog.tile = { rx: 50, ry: 59 };
    near.run(0);
    expect(near.orderUnits).toHaveBeenLastCalledWith([1], OrderType.Move, 50, 66);

    const tie = scoutScenario();
    tie.assignDog();
    tie.run(0);
    expect(tie.orderUnits).toHaveBeenLastCalledWith([1], OrderType.Move, 50, 66);
});

test("a nearby visible resource frontier can win over a slightly closer point without reading hidden ore", () => {
    const s = scoutScenario();
    s.assignDog();
    s.dog.tile = { rx: 50, ry: 51 };
    const visibleOre = s.addResources(62, 50, { ore: 10 }, true);
    const hiddenGems = s.addResources(50, 64, { gems: 20 }, false);
    s.run(0);
    expect(s.orderUnits).toHaveBeenLastCalledWith([1], OrderType.Move, 66, 50);
    expect(s.readResources).toHaveBeenCalledWith(visibleOre);
    expect(s.readResources).not.toHaveBeenCalledWith(hiddenGems);
});

test("keeps the waypoint through movement and new sightings until it is revealed", () => {
    const s = scoutScenario();
    s.assignDog();
    s.dog.tile = { rx: 58, ry: 50 };
    s.run(0);
    expect(s.orderUnits).toHaveBeenLastCalledWith([1], OrderType.Move, 66, 50);
    s.dog.tile = { rx: 50, ry: 60 };
    s.addResources(50, 62, { gems: 5 }, true);
    s.run(18);
    expect(s.orderUnits).toHaveBeenLastCalledWith([1], OrderType.Move, 66, 50);
    s.seen.add(s.east);
    s.run(36);
    expect(s.orderUnits).toHaveBeenLastCalledWith([1], OrderType.Move, 50, 66);
});

test("the waypoint timeout starts after recruitment and advances past an unreachable target", () => {
    const s = scoutScenario();
    expect(s.run(0)).toEqual({ type: "request", unitNameToPriority: { ADOG: 88 } });
    s.assignDog();
    s.dog.tile = { rx: 58, ry: 50 };
    s.run(1000);
    expect(s.orderUnits).toHaveBeenLastCalledWith([1], OrderType.Move, 66, 50);
    s.run(1211);
    expect(s.orderUnits).toHaveBeenLastCalledWith([1], OrderType.Move, 50, 66);
});

test("guards the entrance after revealing the perimeter and leaves Normal alone", () => {
    const s = scoutScenario();
    s.assignDog();
    s.seen.add(s.east).add(s.north);
    s.enemies.set(2, { id: 2, name: "ENGINEER", type: ObjectType.Infantry, zone: ZoneType.Ground, tile: { rx: 60, ry: 50 } });
    s.run(0);
    expect(s.orderUnits).toHaveBeenLastCalledWith([1], OrderType.Attack, 2);

    const normal = scoutScenario("normal");
    normal.assignDog();
    expect(normal.run(0)).toEqual({ type: "noop" });
    expect(normal.orderUnits).not.toHaveBeenCalled();
});
