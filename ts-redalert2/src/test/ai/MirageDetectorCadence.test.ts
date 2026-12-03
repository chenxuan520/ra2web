import { expect, test } from "bun:test";
import { ObjectType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { updateMirageDetector } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/mirageDetector";

function scenario() {
    let tick = 0;
    let reads = 0;
    const terrain = [{ id: 7001, name: "TREE01", type: ObjectType.Terrain, tile: { rx: 10, ry: 10, z: 0 } }];
    const enemyIds: number[] = [];
    const game: any = {
        getCurrentTick: () => tick,
        getAllTerrainObjects: () => terrain.map((tree) => tree.id),
        getGameObjectData: (id: number) => {
            reads++;
            return terrain.find((tree) => tree.id === id);
        },
        getVisibleUnits: (_name: string, relation: string) => (relation === "enemy" ? enemyIds : []),
        mapApi: {
            getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }),
            isVisibleTile: () => true,
        },
    };
    return { game, enemyIds, setTick: (value: number) => { tick = value; }, reads: () => reads };
}

test("mirage terrain scan stays idle between slow-cadence scans", () => {
    const s = scenario();
    updateMirageDetector(s.game, "bot");
    const afterFirstScan = s.reads();
    expect(afterFirstScan).toBeGreaterThan(0);

    for (let tick = 1; tick < 30; tick++) {
        s.setTick(tick);
        updateMirageDetector(s.game, "bot");
    }
    expect(s.reads()).toBe(afterFirstScan);

    s.setTick(30);
    updateMirageDetector(s.game, "bot");
    expect(s.reads()).toBeGreaterThan(afterFirstScan);
});

test("a known enemy Mirage raises the scan cadence", () => {
    const s = scenario();
    s.enemyIds.push(50);
    updateMirageDetector(s.game, "bot");
    const afterFirstScan = s.reads();

    for (let tick = 1; tick < 6; tick++) {
        s.setTick(tick);
        updateMirageDetector(s.game, "bot");
    }
    expect(s.reads()).toBe(afterFirstScan);

    s.setTick(6);
    updateMirageDetector(s.game, "bot");
    expect(s.reads()).toBeGreaterThan(afterFirstScan);
});
