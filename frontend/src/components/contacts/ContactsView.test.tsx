import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "@/test/render";
import { contactsKey } from "@/lib/contacts";
import { ContactsView, sendHref } from "./ContactsView";

const ME = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const ALICE = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const BOB = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";

// user-event flows are slow on loaded CI machines; the default 5 s is too tight.
vi.setConfig({ testTimeout: 20_000 });

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ account: ME }) }));

function seed(contacts: Array<Record<string, string>>) {
  window.localStorage.setItem(
    contactsKey(ME),
    JSON.stringify(
      contacts.map((c, i) => ({ id: String(i), memoType: "none", memo: "", note: "", createdAt: "", updatedAt: "", ...c })),
    ),
  );
}

beforeEach(() => window.localStorage.clear());

describe("ContactsView", () => {
  it("shows an empty state and adds a contact with validation", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ContactsView />);
    await user.click(screen.getByRole("button", { name: "Add your first contact" }));

    const dialog = await screen.findByRole("dialog", { name: "New contact" });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByText("Enter a name.")).toBeInTheDocument();

    await user.type(within(dialog).getByLabelText("Name"), "Alice");
    await user.type(within(dialog).getByLabelText("Address"), ALICE);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const list = screen.getByRole("list", { name: "Contacts" });
    expect(within(list).getByText("Alice")).toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem(contactsKey(ME))!)).toHaveLength(1);
  });

  it("searches, edits and deletes contacts", async () => {
    seed([
      { name: "Alice", address: ALICE },
      { name: "Bob", address: BOB, note: "landlord" },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ContactsView />);

    await user.type(screen.getByRole("searchbox", { name: "Search contacts" }), "landlord");
    const list = screen.getByRole("list", { name: "Contacts" });
    expect(within(list).queryByText("Alice")).not.toBeInTheDocument();
    expect(within(list).getByText("Bob")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Edit Bob" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit contact" });
    const name = within(dialog).getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Robert");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(list).findByText("Robert")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete Robert" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete contact?" });
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(within(list).queryByText("Robert")).not.toBeInTheDocument());
  });

  it("refuses a duplicate address and memo", async () => {
    seed([{ name: "Alice", address: ALICE }]);
    const user = userEvent.setup();
    renderWithProviders(<ContactsView />);
    await user.click(screen.getByRole("button", { name: "New contact" }));
    const dialog = await screen.findByRole("dialog", { name: "New contact" });
    await user.type(within(dialog).getByLabelText("Name"), "Again");
    await user.type(within(dialog).getByLabelText("Address"), ALICE);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("already exists");
  });

  it("imports an export file", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ContactsView />);
    const file = new File([JSON.stringify({ version: 1, contacts: [{ name: "Bob", address: BOB }] })], "c.json", {
      type: "application/json",
    });
    await user.upload(screen.getByLabelText("Import contacts file"), file);
    expect(await screen.findByText("Contacts imported")).toBeInTheDocument();
    expect(screen.getByText("Bob")).toBeInTheDocument();
  });

  it("links to send with the address and text memo", () => {
    expect(sendHref({ address: ALICE, memoType: "text", memo: "rent" })).toBe(`/send?to=${ALICE}&memo=rent`);
    expect(sendHref({ address: ALICE, memoType: "id", memo: "5" })).toBe(`/send?to=${ALICE}`);
  });
});
