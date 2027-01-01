# factql-schema-check

**Your pull request changes the database. Will people still get the right answer when they ask a question about it?**

This is a GitHub check. It reads the change and leaves one comment when the new tables or columns would make questions harder to
answer, or answered wrong.

## The idea

A shop keeps its sales in a notebook. One day somebody adds a second column next to "amount" and calls it "total". They know what
the difference is. They do not write it down.

Next month the owner asks, "How much did we sell?" The helper opens the notebook, sees "amount" and "total", picks one, and gives a
number. It looks fine. Nobody knows it was a guess.

A database is that notebook. The helper is a new colleague, a report, or an AI that turns questions into SQL. The cheapest moment to
write down the difference is while the change is still open, by the person who made it.

## What it looks like

![The comment on a change that renames a column and adds a status number, a second amount and a refund amount](docs/comment.png)

This is the comment for the change in [examples](examples), drawn with GitHub's own Markdown.

## Add it in two minutes

Create `.github/workflows/schema-check.yml`, and change the `schema` line to your own schema file or migrations folder:

```yaml
name: Schema check
on: pull_request

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: schema-check-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: factql/factql-schema-check@v0.1.1
        with:
          schema: db/migrations
```

That is all. There is no account and no key, and you do not need a checkout step.

- It compares the schema **before and after** the pull request, and only speaks about what the pull request changed.
- It keeps **one comment**, updates it on each push, and removes it when there is nothing left to say.
- It **advises**. It fails the check only if you ask it to.

### Try it first on your own machine

You need Node 24. This compares two folders of migrations, or two schema files:

```bash
git clone https://github.com/factql/factql-schema-check && cd factql-schema-check
node src/cli.mjs examples/before examples/after
```

### Settings

| Setting | What it does |
|---|---|
| `schema` | Your schema file (`db/schema.sql`) or the folder with your SQL migrations. One per line if you have several databases. |
| `fail` | `true` fails the check when there is something to look at. Default: `false`. |
| `skip` | Checks to leave out, by the names in the table below. One per line. |

## What it looks for

| Name | It speaks when the change… | A question that goes wrong |
|---|---|---|
| `gone` | renames or drops a table or column | Anything saved with the old name |
| `lookalike-tables` | leaves two tables that look like copies, such as `orders` and `orders_v2` | "How many orders do we have?" |
| `several-amounts` | leaves two amounts and does not say how they differ | "How much did we sell?" |
| `several-dates` | leaves two dates and does not say which is the usual one | "Orders last month" |
| `unexplained-codes` | adds a status or type that nobody explained, or a new code to a list | "How many are active?" |
| `money-no-currency` | adds money with no currency, or a whole number that may be cents | "What did we refund?" |
| `soft-delete` | adds a column that marks rows as deleted while they stay in the table | "How many customers do we have?" |
| `missing-link` | adds a column that points at another table, with no foreign key | "Refunds by order" |
| `missing-key` | adds a table where the same row could be there twice | Any count |
| `one-name-many-meanings` | uses one name for two kinds of thing | Any filter on it |
| `unclear-names` | adds a short name with two readings, such as `inv_no` | "Show me the invoices" |

**To answer it, write it down.** A comment on the column in the database settles most of these, and every tool that reads your
schema can use it:

```sql
COMMENT ON COLUMN orders.status IS '1 = new, 2 = paid, 3 = sent back.';
```

The rules are the same files that run our free [schema checker page](https://factql.ai/schema-checker/?ref=factql-schema-check), where
you can paste a whole schema and see the old problems too.

## What it can read

| Yes | No |
|---|---|
| Plain SQL migrations for Postgres or MySQL, run in the order of their names: Flyway, goose, dbmate, golang-migrate, sql-migrate, Diesel, and the SQL files that Prisma and Drizzle write | Migrations written in code: Rails, Django, Alembic, Laravel, Knex, TypeORM, Liquibase XML or YAML |
| One schema file: `pg_dump --schema-only`, `mysqldump --no-data`, Rails' `structure.sql` | `schema.rb`, `schema.prisma` |
| | SQL Server, Oracle, SQLite, BigQuery |
| | `DO $$ … $$` blocks, procedures and `EXECUTE`: they run code |
| | Views |

When a pull request changes migrations it can't read, the comment **says so** and does not guess. If your migrations are code, save a schema file
next to them, and point the check at that file.

A schema file never says that a column was renamed. The comment then says the column is gone, and names the new one if there is only
one that fits.

## How it stays safe

A pull request can come from anyone, so it is treated as untrusted text.

- **It never runs anything from the pull request**, and never connects to a database. It does not even check the code out: it reads
  the schema files through GitHub's API, as text.
- **Nothing leaves GitHub.** The check runs in your own GitHub run and talks only to GitHub.
- **Two permissions:** read files, write pull request comments.
- **Names can't break out of the comment.** Every sign that means something in Markdown or HTML is turned into plain text, and `@names`
  and `#12` do not become mentions or links.
- **No packages.** It uses only what comes with Node.

### Pull requests from forks

GitHub gives a pull request from a fork a read-only token, so with the workflow above the result goes to the summary page of the run
and there is no comment.

If you want the comment there too, change `on: pull_request` to `on: pull_request_target`. That gives the run a token that can
write, which is dangerous in workflows that run code from the pull request. This check does not. Keep the workflow exactly as above: do **not** add
a checkout or any other step to it.

## How well does it work?

On 26 December 2026 we ran it on the last 12 schema changes of eight public projects: Coder, Lemmy, Mattermost, Langfuse, Documenso, Umami, Windmill and
crates.io. That is 96 changes.

| | |
|---|---|
| Said nothing | 71 changes |
| Only said that it could not read a `DO` block | 5 changes |
| Found something | 20 changes, 56 things in all |

We read every comment, and checked the doubtful ones against the SQL.

- **Two of the 56 were wrong.** A `priority` that is an order was called a code, and a table's own `event_id` was called a link to
  another table.
- **A few were true but not very useful**, such as "two dates" on a login code that has `created_at` and `used_at`.
- **It missed some.** Mattermost writes `userid` and `createat` as one word, so the check does not see a link or a date there. A `runnable_kind`
  column that is part of the primary key is left alone too, although nobody explained it.
- The run also found two faults of our own, both fixed: a column added twice with `IF NOT EXISTS` looked dropped, and a plain `type`
  column was never reported.

This was our own reading of the SQL, on projects we picked. It is not a benchmark.

## What it does not do

- **It does not tell you if a migration is safe to run:** locks, slow rewrites, lost data. Use [Squawk](https://github.com/sbdchd/squawk),
  [Atlas](https://atlasgo.io) or [Bytebase](https://www.bytebase.com) for that. They also report drops and renames, and they work well next to
  this one.
- **It does not know who uses a column.** It says a name is gone, not which report breaks.
- **It trusts your comments.** It sees that a comment is there, not that it is right.
- **It reads names as English.**
- **No comment is not proof** that nothing can go wrong.

## Develop

```bash
npm test
```

Each folder in [test/cases](test/cases) is one pull request: the files before, the files after, and what should be said. If the check got
yours wrong, a new folder there is the best way to tell us.

## Who made this

Built by the team behind [FactQL](https://factql.ai/?ref=factql-schema-check): verified answers from your data, with the query and rows
behind them, or a decline, never a guess. You do not need FactQL to use this check, and it sends nothing to us.

MIT licence.
