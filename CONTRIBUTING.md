# Contributing

This repository is for Cashflo developers and factory agents. This guide
describes how to propose a change.

## Workflow

1. Start from the `dev` branch and create a working branch.

   ```sh
   git checkout dev
   git pull
   git checkout -b my-change
   ```

2. Make your change and commit it on the working branch.

3. Push the working branch and open a **draft** pull request targeting `dev`.

4. Keep the pull request focused on one change. Explain the problem and the
   resulting behavior in the description.

5. A person reviews and merges the pull request. Agents and contributors must
   not merge pull requests.

6. `main` is updated separately. Do not target `main` for a regular change.

## Review

- Aim for small pull requests that are easy to review.
- Fix review comments on the same branch and push again.
- A pull request is ready for review when it has no draft state. A reviewer
  decides when it is ready to merge.

## Branches

- `dev`: the integration branch. Branch from it and target it with pull
  requests.
- `main`: updated separately from `dev`.

Do not rewrite or delete shared branches.
