import {
  boolean,
  defineApp,
  defineProvider,
  mutation,
  number,
  object,
  query,
  router,
  secrets,
  string,
  withApprovals,
} from "apps";
import { always } from "apps/operations/approval";
import { issuesPage, type LinearIssuesResponse } from "./inventory.js";

const endpoint = "https://api.linear.app/graphql";

async function linearGraphql<T>(
  ctx: { readonly fetch: typeof fetch; readonly signal: AbortSignal },
  apiKey: string,
  queryText: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const response = await ctx.fetch(endpoint, {
    method: "POST",
    signal: ctx.signal,
    headers: {
      Authorization: apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query: queryText, variables }),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`Linear HTTP ${response.status}`), { status: response.status });
  }
  return (await response.json()) as T;
}

const linear = defineProvider({
  name: "Linear",
  hosts: ["api.linear.app"],
  auth: {
    token: secrets({
      label: "Personal API key",
      fields: object({ apiKey: string({ minLength: 1 }) }),
    }),
  },
  async health({ account, fetch, signal }) {
    const res = await linearGraphql<{
      data?: { viewer?: { id?: string; name?: string; email?: string } };
      errors?: { message?: string }[];
    }>({ fetch, signal }, account.fields.apiKey, "{ viewer { id name email } }");
    const viewer = res.data?.viewer;
    if (!viewer?.id) throw new Error(res.errors?.[0]?.message || "Invalid Linear API key");
    return {
      accountInfo: {
        externalId: viewer.id,
        displayName: viewer.name || viewer.email || viewer.id,
      },
    };
  },
});

export default defineApp(
  { user: { accounts: { linear: linear.many() } } },
  async ({ user }) => {
    const getKey = (filter?: string) => {
      const linked = user?.accounts.linear ?? [];
      if (linked.length === 0) {
        throw new Error("No Linear account is linked. Connect one first.");
      }
      const needle = filter?.trim().toLowerCase();
      if (needle) {
        const match = linked.find(
          (a) =>
            (a.externalId ?? "").toLowerCase() === needle ||
            (a.id ?? "").toLowerCase() === needle,
        );
        if (!match?.fields?.apiKey) {
          throw new Error("No linked Linear account matches the requested `account` ID.");
        }
        return match.fields.apiKey;
      }
      if (linked.length > 1) {
        throw new Error(
          "Multiple Linear accounts are linked; pass `account` (externalId or account ID) explicitly.",
        );
      }
      const acct = linked[0];
      if (!acct?.fields?.apiKey) throw new Error("No Linear account is linked. Connect one first.");
      return acct.fields.apiKey;
    };

    const issues = query(
      {
        description: "List a page of Linear issues with state, assignee, labels, description and comments.",
        input: object({
          account: string().optional(),
          cursor: string().optional(),
          pageSize: number().optional(),
          includeArchived: boolean().optional(),
        }),
      },
      async (ctx, input) =>
        issuesPage(
          (q, vars) => linearGraphql<LinearIssuesResponse>(ctx, getKey(input.account), q, vars),
          {
            cursor: input.cursor,
            pageSize: input.pageSize,
            includeArchived: input.includeArchived,
          },
        ),
    );

    const teams = query(
      {
        description: "List Linear teams with their IDs, keys and names.",
        input: object({
          account: string().optional(),
        }),
      },
      async (ctx, input) => {
        const res = await linearGraphql<{
          data?: { teams?: { nodes?: { id: string; key: string; name: string }[] } };
          errors?: { message?: string }[];
        }>(ctx, getKey(input.account), "{ teams { nodes { id key name } } }");
        if (res.errors?.length) throw new Error(res.errors[0]?.message || "Linear GraphQL error");
        return { teams: res.data?.teams?.nodes ?? [] };
      },
    );

    const createIssue = mutation(
      {
        description: "Create a new Linear issue in a team.",
        input: object({
          account: string().optional(),
          teamId: string({ minLength: 1 }),
          title: string({ minLength: 1 }),
          description: string().optional(),
        }),
      },
      async (ctx, input) => {
        const { account, ...issueInput } = input;
        const res = await linearGraphql<{
          data?: { issueCreate?: { success: boolean; issue?: { id: string; identifier: string; url: string } } };
          errors?: { message?: string }[];
        }>(
          ctx,
          getKey(account),
          "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }",
          { input: issueInput },
        );
        if (res.errors?.length) throw new Error(res.errors[0]?.message || "Linear GraphQL error");
        return res.data?.issueCreate ?? { success: false };
      },
    );

    const addComment = mutation(
      {
        description: "Add a comment to a Linear issue by issue ID.",
        input: object({
          account: string().optional(),
          issueId: string({ minLength: 1 }),
          body: string({ minLength: 1 }),
        }),
      },
      async (ctx, input) => {
        const { account, ...commentInput } = input;
        const res = await linearGraphql<{
          data?: { commentCreate?: { success: boolean; comment?: { id: string; url: string } } };
          errors?: { message?: string }[];
        }>(
          ctx,
          getKey(account),
          "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }",
          { input: commentInput },
        );
        if (res.errors?.length) throw new Error(res.errors[0]?.message || "Linear GraphQL error");
        return res.data?.commentCreate ?? { success: false };
      },
    );

    const tools = withApprovals(
      router(
        { issues, teams, createIssue, addComment },
        { title: "Linear", description: "Index Linear issues and comments, and create or comment on issues." },
      ),
      (tool) => (tool.kind === "mutation" ? always() : undefined),
    );
    return { tools };
  },
);
