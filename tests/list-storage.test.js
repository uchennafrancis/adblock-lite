import test from "node:test";
import assert from "node:assert/strict";
import {
  getListCosmetic, getListData, removeListData, setListData
} from "../src/settings-store.js";

const COSMETIC = { hide: [{ type: "hide", selector: ".ad", include: [], exclude: [] }], unhide: [], pageExceptions: [] };
const NETWORK = [{ priority: 10, action: { type: "block" }, condition: { urlFilter: "||a.example^" } }];
const createData = () => ({ meta: {}, network: NETWORK, cosmetic: COSMETIC, rejected: [], stats: { network: 1 } });

/** Minimal chrome.storage.local that records which keys are read. */
function installFakeStorage(initial = {}) {
  const store = new Map(Object.entries(structuredClone(initial)));
  const reads = [];
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          reads.push(key);
          return store.has(key) ? { [key]: structuredClone(store.get(key)) } : {};
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) store.set(key, structuredClone(value));
        },
        async remove(keys) {
          for (const key of [keys].flat()) store.delete(key);
        }
      }
    }
  };
  return { store, reads };
}

test("hide filters are read without loading the list's network rules", async () => {
  const { reads } = installFakeStorage();
  await setListData("easylist", createData());
  assert.deepEqual(await getListCosmetic("easylist"), COSMETIC);
  assert.deepEqual(reads, ["listCosmetic:easylist"]);
});

test("list data keeps its network rules and report but not a second copy of the hide filters", async () => {
  installFakeStorage();
  await setListData("easylist", createData());
  const data = await getListData("easylist");
  assert.deepEqual(data.network, NETWORK);
  assert.deepEqual(data.stats, { network: 1 });
  assert.equal("cosmetic" in data, false);
});

test("lists saved by the previous version still work and the next update converts them", async () => {
  const { store } = installFakeStorage({ "listData:easylist": createData() });
  assert.deepEqual(await getListCosmetic("easylist"), COSMETIC);

  await setListData("easylist", createData());
  assert.equal("cosmetic" in store.get("listData:easylist"), false);
  assert.deepEqual(await getListCosmetic("easylist"), COSMETIC);
});

test("removing a list deletes both stored parts", async () => {
  const { store } = installFakeStorage();
  await setListData("user-1", createData());
  await removeListData("user-1");
  assert.equal(store.size, 0);
  assert.equal(await getListCosmetic("user-1"), null);
});
