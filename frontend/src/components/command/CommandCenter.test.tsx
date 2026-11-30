import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeProvider } from "@/components/theme/ThemeProvider";
import { contactsKey } from "@/lib/contacts";
import { renderWithProviders } from "@/test/render";
import { CommandButton, CommandCenter } from "./CommandCenter";

vi.setConfig({ testTimeout: 20_000 });

const ME = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const ALICE = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const push = vi.fn();
const replace = vi.fn();
const signOut = vi.fn(async () => {});

vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace }) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ account: ME, signOut }) }));

function setup() {
  return renderWithProviders(
    <ThemeProvider>
      <CommandCenter>
        <CommandButton />
        <input aria-label="Some field" />
      </CommandCenter>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  push.mockReset();
  replace.mockReset();
  window.localStorage.clear();
});

describe("CommandCenter", () => {
  it("opens with Ctrl+K, filters and runs a navigation command", async () => {
    const user = userEvent.setup();
    setup();
    await user.keyboard("{Control>}k{/Control}");
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox", { name: "Search commands" });
    expect(input).toHaveFocus();

    await user.type(input, "insi");
    const options = within(dialog).getAllByRole("option");
    expect(options[0]).toHaveTextContent("Insights");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Enter}");
    expect(push).toHaveBeenCalledWith("/insights");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command palette" })).not.toBeInTheDocument());
  });

  it("moves the selection with the arrow keys and closes on Escape", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "Open command palette" }));
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    await user.keyboard("{ArrowDown}");
    expect(within(dialog).getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowUp}{ArrowUp}");
    const options = within(dialog).getAllByRole("option");
    expect(options[options.length - 1]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("lists contacts as send commands", async () => {
    window.localStorage.setItem(
      contactsKey(ME),
      JSON.stringify([{ id: "1", name: "Alice", address: ALICE, memoType: "none", memo: "", note: "", createdAt: "", updatedAt: "" }]),
    );
    const user = userEvent.setup();
    setup();
    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByRole("combobox"), "alice");
    await user.click(screen.getByRole("option", { name: "Send to Alice" }));
    expect(push).toHaveBeenCalledWith(`/send?to=${ALICE}`);
  });

  it("navigates with g-sequences, shows help with ?, and ignores typing in fields", async () => {
    const user = userEvent.setup();
    setup();
    await user.keyboard("gs");
    expect(push).toHaveBeenCalledWith("/send");

    await user.click(screen.getByRole("textbox", { name: "Some field" }));
    await user.keyboard("gd");
    expect(push).toHaveBeenCalledTimes(1);

    (document.activeElement as HTMLElement).blur();
    await user.keyboard("?");
    const help = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    expect(within(help).getByText("Go to Dashboard")).toBeInTheDocument();
  });

  it("runs actions such as sign out", async () => {
    const user = userEvent.setup();
    setup();
    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByRole("combobox"), "sign out");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(signOut).toHaveBeenCalled();
  });
});
