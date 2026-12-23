import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));

// New file: no existing test renders the route error boundaries.
import GlobalError from "@/app/(dashboard)/error";
import AdminError from "@/app/(admin)/admin/error";
import AlertsError from "@/app/(dashboard)/alerts/error";
import DashboardsError from "@/app/(dashboard)/dashboards/error";
import IssuesError from "@/app/(dashboard)/issues/error";
import LogsError from "@/app/(dashboard)/logs/error";
import LogDetailError from "@/app/(dashboard)/logs/[id]/error";
import SearchError from "@/app/(dashboard)/logs/search/error";
import SettingsError from "@/app/(dashboard)/settings/error";

// What Next.js puts in error.message in a production build for an error thrown
// in a server component: not empty, so an "or fallback" rendering shows it.
const SERVER_NOTICE =
  "An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details. A digest property is included on this error instance which may provide additional details about the nature of the error.";

const boundaries = [
  { label: "(dashboard)", ErrorComponent: GlobalError, title: "Something went wrong", message: "An unexpected error occurred. Please try again.", button: "Try again" },
  { label: "admin", ErrorComponent: AdminError, title: "Something went wrong", message: "An unexpected error occurred. Please try again.", button: "Try again" },
  { label: "alerts", ErrorComponent: AlertsError, title: "Failed to load alerts", message: "Could not fetch alert data. Please try again.", button: "Retry" },
  { label: "dashboards", ErrorComponent: DashboardsError, title: "Failed to load dashboard", message: "Could not fetch dashboard data. Please try again.", button: "Retry" },
  { label: "issues", ErrorComponent: IssuesError, title: "Failed to load issues", message: "Could not fetch grouped issues right now. Please try again.", button: "Retry" },
  { label: "logs", ErrorComponent: LogsError, title: "Failed to load logs", message: "Could not connect to the log backend. Please check the service status.", button: "Retry" },
  { label: "logs/[id]", ErrorComponent: LogDetailError, title: "Failed to load log detail", message: "Could not load the log entry.", button: "Retry" },
  { label: "logs/search", ErrorComponent: SearchError, title: "Failed to load search", message: "Could not connect to the log backend. Check that the API is running.", button: "Retry" },
  { label: "settings", ErrorComponent: SettingsError, title: "Failed to load settings", message: "Could not fetch workspace data. Please try again.", button: "Retry" },
] as const;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe.each(boundaries)("$label error boundary", ({ ErrorComponent, title, message, button }) => {
  it.each([
    { name: "a decimal digest", digest: "2446578293", reference: "Reference: 2446578293" },
    { name: "a digest with an @ suffix", digest: "2446578293@E394", reference: "Reference: 2446578293" },
  ])("shows the fixed text, not the replaced server message, and the digest reference for $name", ({ digest, reference }) => {
    const error = Object.assign(new Error(SERVER_NOTICE), { digest });
    render(<ErrorComponent error={error} reset={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: button })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Server Components render");
    expect(screen.getByText(reference)).toBeInTheDocument();
  });

  it("shows the fixed text, not the raw browser message, and no reference without a digest", () => {
    render(<ErrorComponent error={new TypeError("Failed to fetch")} reset={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: button })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Failed to fetch");
    expect(screen.queryByText(/Reference:/)).toBeNull();
  });

  it("renders the title as the page's only h1 and no other heading", () => {
    render(<ErrorComponent error={new Error(SERVER_NOTICE)} reset={vi.fn()} />);
    const headings = screen.getAllByRole("heading");
    expect(headings).toHaveLength(1);
    expect(headings[0].tagName).toBe("H1");
    expect(headings[0]).toHaveTextContent(title);
  });

  it("clicking the button resets the boundary and re-requests the route from the server", () => {
    const reset = vi.fn();
    render(<ErrorComponent error={new Error(SERVER_NOTICE)} reset={reset} />);
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("shows a disabled loading button while the retry is in flight and a second click starts no second request", () => {
    const reset = vi.fn();
    render(<ErrorComponent error={new Error(SERVER_NOTICE)} reset={reset} />);
    fireEvent.click(screen.getByRole("button", { name: button }));
    fireEvent.click(screen.getByRole("button", { name: "Loading..." }));
    fireEvent.click(screen.getByRole("button", { name: "Loading..." }));
    expect(screen.getByRole("button", { name: "Loading..." })).toBeDisabled();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });
});
