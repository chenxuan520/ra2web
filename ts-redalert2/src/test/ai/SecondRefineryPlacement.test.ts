import { expect, test } from "bun:test";
import { getBrutalRefineryPlacement } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/baseStretchPlacement";
import { ObjectType, Vector2 } from "../../game/ai/thirdpartbot/builtIn/game-api";

function refineryPlacement(existingCount: number, resourceSites = [{ rx: 29, ry: 11, ore: 15, gems: 0 }]) {
    const tile = (rx: number, ry: number) => ({ rx, ry, z: 0, id: `${rx},${ry}` });
    const spacious = tile(12, 10);
    const close = tile(24, 10);
    const closeAlternate = tile(24, 13);
    const candidates = [spacious, close, closeAlternate];
    const resources = resourceSites.map(site => ({ tile: tile(site.rx, site.ry), ore: site.ore, gems: site.gems }));
    const hidden = new Set<string>();
    const disconnectedDocks = new Set<string>();
    const hiddenDetours = new Map<string, ReturnType<typeof tile>>();
    const objects = [
        { tile: tile(20, 10), foundation: { width: 3, height: 3 }, rules: { type: ObjectType.Building, baseNormal: true } },
        ...Array.from({ length: existingCount }, (_, index) => ({ tile: tile(16 + index * 8, 25),
            foundation: { width: 4, height: 3 }, rules: { type: ObjectType.Building, baseNormal: true, refinery: true } })),
    ];
    const player = { name: "bot", startLocation: new Vector2(20, 10), country: { name: "Americans" } };
    const game = {
        getCurrentTick: () => 4500,
        getPlayerData: () => player,
        getVisibleUnits: (_name: string, relation: string, filter: (rules: object) => boolean) => relation === "self"
            ? objects.flatMap((unit, id) => filter(unit.rules) ? [id] : []) : [],
        getGameObjectData: (id: number) => objects[id],
        getUnitData: (id: number) => objects[id],
        getBuildingPlacementData: () => ({ foundation: { width: 4, height: 3 } }),
        canPlaceBuilding: () => true,
        mapApi: {
            getAllTilesResourceData: () => resources,
            getTile: tile,
            isVisibleTile: (tile: { id: string }) => !hidden.has(tile.id),
            isPassableTile: () => true,
            getRealMapSize: () => ({ width: 80, height: 80 }),
            getTilesInRect: ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
                candidates.filter(t => t.rx >= x && t.ry >= y && t.rx < x + width && t.ry < y + height),
            getReachabilityMap: () => { throw new Error("Placement may only use a visible path"); },
            findPath: (_speed: number, start: { tile: ReturnType<typeof tile> }, destination: { tile: ReturnType<typeof tile> }) => {
                if (disconnectedDocks.has(start.tile.id)) return [];
                const detour = hiddenDetours.get(destination.tile.id);
                return detour ? [start, { tile: detour }, destination] : [start, destination];
            },
        },
    };
    const rules = { name: "GAREFN", type: ObjectType.Building, adjacent: 14 };
    return { spacious, close, closeAlternate, hidden, disconnectedDocks,
        detourTo(target: string, x: number, y: number) {
            const waypoint = tile(x, y);
            hidden.add(waypoint.id);
            hiddenDetours.set(target, waypoint);
        },
        choose: () => getBrutalRefineryPlacement(game as any, player as any, rules as any) };
}

test("a second refinery serving visible ore can use a tighter gap than a distant spacious site", () => {
    const site = refineryPlacement(1);
    expect(site.choose()).toEqual(site.close);
});

test("a nearby but disconnected dock loses to another legal second-refinery dock", () => {
    const site = refineryPlacement(1);
    site.disconnectedDocks.add("28,11");
    expect(site.choose()).toEqual(site.closeAlternate);
});

test("compares actual visible gems to ore, even if the gem site uses a tighter gap", () => {
    const site = refineryPlacement(1, [{ rx: 19, ry: 11, ore: 15, gems: 0 }, { rx: 30, ry: 11, ore: 0, gems: 15 }]);
    expect(site.choose()).toEqual(site.close);
    const hiddenGems = refineryPlacement(1, [{ rx: 19, ry: 11, ore: 15, gems: 0 }, { rx: 30, ry: 11, ore: 0, gems: 15 }]);
    hiddenGems.hidden.add("30,11");
    expect(hiddenGems.choose()).toEqual(hiddenGems.spacious);
});

test("a failed visible gem path still allows a reachable ore target from the same site", () => {
    const site = refineryPlacement(1, [{ rx: 28, ry: 10, ore: 0, gems: 15 }, { rx: 29, ry: 11, ore: 15, gems: 0 }]);
    site.detourTo("28,10", 29, 10);
    expect(site.choose()).toEqual(site.close);
});

test.each([0, 2])("keeps spacious placement when %d refineries already exist", existing => {
    const site = refineryPlacement(existing);
    expect(site.choose()).toEqual(site.spacious);
});
