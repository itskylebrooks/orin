import { beforeEach, describe, expect, it } from "vitest";
import { allowUser, isAllowed, registerFirstContact, removeUser } from "../src/core/access.js";
import { MemoryStore } from "../src/core/store.js";

const OWNER = 1000;
const stranger = { id: 2000, first_name: "Test", last_name: "User", username: "test_user", language_code: "ru" };

describe("allowlist", () => {
  let store: MemoryStore;
  beforeEach(() => {
    store = new MemoryStore();
  });

  it("always allows the owner, even with no record", async () => {
    expect(await isAllowed(store, OWNER, OWNER)).toBe(true);
  });

  it("rejects unknown users", async () => {
    expect(await isAllowed(store, OWNER, stranger.id)).toBe(false);
  });

  it("reports first contact exactly once and keeps the user pending", async () => {
    expect(await registerFirstContact(store, stranger)).toBe(true);
    expect(await registerFirstContact(store, stranger)).toBe(false);
    expect(await isAllowed(store, OWNER, stranger.id)).toBe(false);
    expect(await store.getUser(stranger.id)).toMatchObject({ name: "Test User", username: "test_user", status: "pending", lang: "ru" });
  });

  it("allows a pending user and keeps what is known about them", async () => {
    await registerFirstContact(store, stranger);
    await allowUser(store, stranger.id);
    expect(await isAllowed(store, OWNER, stranger.id)).toBe(true);
    expect(await store.getUser(stranger.id)).toMatchObject({ name: "Test User", lang: "ru", status: "allowed" });
  });

  it("allows a user by ID before they ever write", async () => {
    await allowUser(store, 3000, "Friend");
    expect(await isAllowed(store, OWNER, 3000)).toBe(true);
    expect(await registerFirstContact(store, { id: 3000, first_name: "Friend" })).toBe(false);
  });

  it("removes a user, who then stays silent-blocked", async () => {
    await allowUser(store, stranger.id);
    expect(await removeUser(store, stranger.id)).toBe(true);
    expect(await isAllowed(store, OWNER, stranger.id)).toBe(false);
    // Not a first contact any more: no second reply, no second notification.
    expect(await registerFirstContact(store, stranger)).toBe(false);
    expect(await removeUser(store, stranger.id)).toBe(false);
  });

  it("cannot remove the owner's access by removing a record", async () => {
    await allowUser(store, OWNER);
    await removeUser(store, OWNER);
    expect(await isAllowed(store, OWNER, OWNER)).toBe(true);
  });
});
