import { must, normal } from "./support.mjs";

export async function semantics({ page, run }) {
  const article = page.locator(".reading-document");
  if (await article.count())
    await run({
      id: "reading-order",
      kind: "semantics",
      operation: async () => {
        const order = await article.evaluate((document) => {
          const title = document.querySelector("h1");
          const metadata = document.querySelector(".reading-metadata");
          const body = document.querySelector(".publication-body");
          const related = document.ownerDocument.querySelector(
            "main .reading-related",
          );
          const before = (first, second) =>
            first &&
            second &&
            Boolean(
              first.compareDocumentPosition(second) &
                Node.DOCUMENT_POSITION_FOLLOWING,
            );
          return {
            opening:
              before(title, body) &&
              (!metadata ||
                (before(title, metadata) && before(metadata, body))),
            related:
              !related ||
              (!document.contains(related) && before(document, related)),
          };
        });
        must(
          order.opening && order.related,
          "Reading order must keep the opening before the body and related navigation after the article.",
        );
        const related = page.locator(".reading-related");
        if (await related.count()) {
          const snapshot = await related.ariaSnapshot();
          must(
            /^\s*- navigation ".+"/.test(snapshot),
            "Related links need a named navigation landmark.",
          );
          const titles = related.locator(".reading-card h3 a");
          must(
            (await titles
              .and(related.getByRole("link", { name: /\S/ }))
              .count()) === (await titles.count()),
            "An inactive related article lost its accessible link.",
          );
        }
        return order;
      },
    });

  const footer = page.locator(".frame__footer .frame__footer-icon");
  if (await footer.count())
    await run({
      id: "footer-link-names",
      kind: "semantics",
      operation: async () => {
        const count = await footer.count();
        must(
          (await footer.and(page.getByRole("link", { name: /\S/ })).count()) ===
            count,
          "A footer icon link lacks an accessible name.",
        );
        return { count };
      },
    });

  const questions = page.locator(".faq-item");
  if (await questions.count())
    await run({
      id: "faq-headings",
      kind: "semantics",
      operation: async () => {
        const count = await questions.count();
        const summaries = questions.locator(":scope > summary");
        must(
          (await summaries.count()) === count &&
            (await summaries.locator(":scope > h3").count()) === count &&
            (await summaries
              .getByRole("heading", { level: 3, name: /\S/ })
              .count()) === count,
          "Each FAQ disclosure must expose its question as an H3.",
        );
        const summary = summaries.first();
        const state = () => summary.evaluate((node) => node.parentElement.open);
        const initial = await state();
        await summary.press("Enter");
        must(
          (await state()) !== initial,
          "The FAQ did not open or close from the keyboard.",
        );
        await summary.press("Enter");
        must(
          (await state()) === initial,
          "The FAQ did not restore its initial state from the keyboard.",
        );
        return { count };
      },
    });

  const offerings = page.locator(".service-example__conditions");
  if (await offerings.count())
    await run({
      id: "service-offerings",
      kind: "semantics",
      operation: async () => {
        const count = await offerings.count();
        must(
          (await offerings.and(page.getByRole("list")).count()) === count,
          "Service offerings must be exposed as lists.",
        );
        const grouped = await offerings.evaluateAll((lists) =>
          lists.every(
            (list) =>
              list.children.length &&
              Array.from(list.children).every(
                (item) =>
                  item.matches("li") &&
                  item.querySelector(":scope > h3")?.textContent.trim() &&
                  item.querySelector(":scope > p")?.textContent.trim(),
              ),
          ),
        );
        must(
          grouped,
          "Each service list item must keep its heading and description together.",
        );
        return { count };
      },
    });

  const catalogues = page.locator(".catalogue");
  if (await catalogues.count())
    await run({
      id: "catalogue-captions",
      kind: "semantics",
      operation: async () => {
        const source = await page.request.get(page.url(), { maxRedirects: 0 });
        must(source.ok(), "Cannot read the catalogue's native page.");
        const html = await source.text();
        await source.dispose();
        const native = await page.evaluate((html) => {
          const document = new DOMParser().parseFromString(html, "text/html");
          return [...document.querySelectorAll(".catalogue")].map((root) =>
            [
              ...root.querySelectorAll(".catalogue-entry .folder-card__copy"),
            ].map((copy) => {
              const heading = copy.querySelector("h2,h3");
              return {
                title: heading?.textContent.trim(),
                href: heading?.querySelector("a")?.getAttribute("href"),
                caption: [...copy.children]
                  .filter((node) => !/^H[1-6]$/.test(node.tagName))
                  .map((node) => node.textContent.trim())
                  .join(" ")
                  .trim(),
              };
            }),
          );
        }, html);
        must(
          (await catalogues.count()) === native.length,
          "Catalogue count changed during enhancement.",
        );
        for (let index = 0; index < native.length; index++) {
          const root = catalogues.nth(index);
          if (!native[index].length) continue;
          await root.and(page.locator(".catalogue--ready")).waitFor();
          const copies = root.locator(
            ".catalogue-entry:not([data-catalogue-clone]) .folder-card__copy",
          );
          const panels = root.locator(".catalogue__detail");
          must(
            (await copies.count()) === native[index].length &&
              (await panels.count()) === native[index].length,
            "Each native catalogue entry needs one rendered card and caption.",
          );
          const clones = root.locator("[data-catalogue-clone]");
          must(
            (await clones
              .and(page.locator('[inert][aria-hidden="true"]'))
              .count()) === (await clones.count()) &&
              (await clones.locator("a[href]").count()) === 0,
            "Decorative catalogue copies must stay silent and carry no links.",
          );
          for (const [entry, expected] of native[index].entries()) {
            const copy = copies.nth(entry);
            const panel = panels.nth(entry);
            const title = copy.locator("h2,h3");
            must(
              expected.title &&
                normal(await title.textContent()) === normal(expected.title),
              "Rendered catalogue title differs from its native entry.",
            );
            if (expected.href)
              must(
                (await title
                  .getByRole("link", {
                    name: normal(expected.title),
                    exact: true,
                  })
                  .getAttribute("href")) === expected.href,
                "A native catalogue destination changed or lost its accessible title link.",
              );
            const group = panel.and(
              root.getByRole("group", {
                name: normal(expected.title),
                exact: true,
              }),
            );
            must(
              (await group.count()) === 1 &&
                normal(await panel.textContent()) === normal(expected.caption),
              "Rendered catalogue caption is missing or belongs to another entry.",
            );
            if (expected.caption) {
              const snapshot = normal(await group.ariaSnapshot());
              const paragraphs = panel.locator("p");
              must(
                snapshot.includes(" - ") &&
                  (await group.getByRole("paragraph").count()) ===
                    (await paragraphs.count()),
                "Part of an inactive catalogue caption disappeared from the accessibility tree.",
              );
            }
          }
          const inactive = await root
            .locator(
              '.catalogue-entry:not([data-catalogue-clone])[data-active="false"] :is(h2,h3) a[href]',
            )
            .elementHandles();
          if (inactive.length) {
            const [link] = inactive;
            await page.keyboard.press("Tab");
            await link.focus();
            must(
              await link.evaluate(
                (anchor) =>
                  anchor.closest(".catalogue-entry").dataset.active === "true",
              ),
              "Keyboard focus did not bring its catalogue card forward.",
            );
            await link.evaluate((anchor) => anchor.blur());
          }
        }
        return {
          count: native.reduce((total, entries) => total + entries.length, 0),
        };
      },
    });
}
