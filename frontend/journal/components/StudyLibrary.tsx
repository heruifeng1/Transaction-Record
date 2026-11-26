"use client";

import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { InlineNode, MarkdownBlock } from "@/lib/markdown";
import type { StudyDoc, StudyKind } from "@/lib/study";

interface StudyLibraryProps {
  docs: StudyDoc[];
  initialSlug?: string;
}

interface LightboxImage {
  src: string;
  alt: string;
  title?: string;
}

function renderInlines(
  nodes: InlineNode[],
  onOpenImage: (img: LightboxImage) => void,
  keyPrefix = "in",
): ReactNode {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case "text":
        return <Fragment key={key}>{node.value}</Fragment>;
      case "break":
        return <br key={key} />;
      case "code":
        return <code key={key}>{node.value}</code>;
      case "strong":
        return <strong key={key}>{renderInlines(node.children, onOpenImage, key)}</strong>;
      case "em":
        return <em key={key}>{renderInlines(node.children, onOpenImage, key)}</em>;
      case "del":
        return <del key={key}>{renderInlines(node.children, onOpenImage, key)}</del>;
      case "link": {
        const external = /^https?:\/\//i.test(node.href);
        return (
          <a
            key={key}
            href={node.href}
            target={external ? "_blank" : undefined}
            rel={external ? "noopener noreferrer" : undefined}
          >
            {renderInlines(node.children, onOpenImage, key)}
          </a>
        );
      }
      case "image":
        if (!node.src) return null;
        return (
          <img
            key={key}
            className="study-inline-img"
            src={node.src}
            alt={node.alt}
            title={node.title || node.alt || "点击查看大图"}
            onClick={() => onOpenImage({ src: node.src, alt: node.alt, title: node.title })}
          />
        );
    }
  });
}

function renderBlocks(
  blocks: MarkdownBlock[],
  onOpenImage: (img: LightboxImage) => void,
  keyPrefix = "blk",
): ReactNode {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.type) {
      case "heading": {
        const Tag = `h${block.level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
        return (
          <Tag key={key} id={block.id}>
            {renderInlines(block.children, onOpenImage, key)}
          </Tag>
        );
      }
      case "paragraph":
        return <p key={key}>{renderInlines(block.children, onOpenImage, key)}</p>;
      case "figure":
        if (!block.src) return null;
        return (
          <figure key={key} className="study-figure">
            <button
              type="button"
              className="study-figure-btn"
              onClick={() =>
                onOpenImage({ src: block.src, alt: block.alt, title: block.title })
              }
              title="点击放大查看图片"
            >
              <img src={block.src} alt={block.alt} />
            </button>
            {(block.title || block.alt) && (
              <figcaption>{block.title || block.alt}</figcaption>
            )}
          </figure>
        );
      case "blockquote":
        return (
          <blockquote key={key}>
            {renderBlocks(block.blocks, onOpenImage, `${key}-q`)}
          </blockquote>
        );
      case "code":
        return (
          <div key={key} className="study-code-wrap">
            {block.lang && <span className="study-code-lang">{block.lang}</span>}
            <pre>
              <code>{block.code}</code>
            </pre>
          </div>
        );
      case "list": {
        const ListTag = block.ordered ? "ol" : "ul";
        return (
          <ListTag
            key={key}
            start={block.ordered && block.start !== 1 ? block.start : undefined}
          >
            {block.items.map((item, itemIdx) => (
              <li
                key={`${key}-li-${itemIdx}`}
                className={item.checked !== undefined ? "study-task-item" : undefined}
              >
                {item.checked !== undefined && (
                  <input type="checkbox" checked={item.checked} readOnly tabIndex={-1} />
                )}
                <span>{renderInlines(item.inlines, onOpenImage, `${key}-li-${itemIdx}`)}</span>
              </li>
            ))}
          </ListTag>
        );
      }
      case "table":
        return (
          <div key={key} className="study-table-wrap">
            <table className="study-table">
              <thead>
                <tr>
                  {block.headers.map((cell, colIdx) => (
                    <th
                      key={`${key}-th-${colIdx}`}
                      style={
                        block.aligns[colIdx]
                          ? { textAlign: block.aligns[colIdx] ?? undefined }
                          : undefined
                      }
                    >
                      {renderInlines(cell, onOpenImage, `${key}-th-${colIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIdx) => (
                  <tr key={`${key}-tr-${rowIdx}`}>
                    {row.map((cell, colIdx) => (
                      <td
                        key={`${key}-td-${rowIdx}-${colIdx}`}
                        style={
                          block.aligns[colIdx]
                            ? { textAlign: block.aligns[colIdx] ?? undefined }
                            : undefined
                        }
                      >
                        {renderInlines(cell, onOpenImage, `${key}-td-${rowIdx}-${colIdx}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "hr":
        return <hr key={key} />;
    }
  });
}

export default function StudyLibrary({ docs, initialSlug = "" }: StudyLibraryProps) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | StudyKind>("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [authorFilter, setAuthorFilter] = useState<string>("all");
  const [activeSlug, setActiveSlug] = useState<string>(() => {
    if (initialSlug && docs.some((d) => d.slug === initialSlug)) return initialSlug;
    return docs[0]?.slug ?? "";
  });
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const doc of docs) set.add(doc.category);
    return [...set];
  }, [docs]);

  const authors = useMemo(() => {
    const set = new Set<string>();
    for (const doc of docs) set.add(doc.author);
    return [...set];
  }, [docs]);

  const filteredDocs = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return docs.filter((doc) => {
      if (kindFilter !== "all" && doc.kind !== kindFilter) return false;
      if (categoryFilter !== "all" && doc.category !== categoryFilter) return false;
      if (authorFilter !== "all" && doc.author !== authorFilter) return false;
      if (terms.length === 0) return true;
      const haystack = [
        doc.title,
        doc.author,
        doc.category,
        doc.notebook,
        ...doc.tags,
        ...doc.thesis,
        ...doc.evidence,
        doc.plainText,
      ]
        .join("\n")
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [docs, query, kindFilter, categoryFilter, authorFilter]);

  const activeDoc = useMemo(() => {
    return (
      filteredDocs.find((d) => d.slug === activeSlug) ??
      docs.find((d) => d.slug === activeSlug) ??
      filteredDocs[0] ??
      null
    );
  }, [filteredDocs, docs, activeSlug]);

  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLightbox(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox]);

  const selectDoc = (slug: string) => {
    setActiveSlug(slug);
    const url = new URL(window.location.href);
    url.searchParams.set("doc", slug);
    window.history.replaceState(null, "", url.toString());
  };

  return (
    <div className="study-shell">
      <aside className="study-sidebar">
        <div className="study-sidebar-head">
          <div className="study-sidebar-title">
            <span>我的学习资料</span>
            <span className="study-count">{filteredDocs.length} / {docs.length}</span>
          </div>
          <button
            type="button"
            className="study-refresh-btn"
            onClick={() => router.refresh()}
            title="重新扫描 docs/study 目录"
          >
            刷新
          </button>
        </div>

        <div className="study-search-box">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索标题、观点、作者、标签或正文…"
            aria-label="搜索学习资料"
          />
        </div>

        <div className="study-filters">
          <div className="study-kind-tabs" role="tablist" aria-label="资料形态">
            {(
              [
                ["all", "全部"],
                ["article", "文章"],
                ["snippet", "片段"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={kindFilter === val}
                className={kindFilter === val ? "is-active" : undefined}
                onClick={() => setKindFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>

          {categories.length > 1 && (
            <div className="study-cat-pills">
              <button
                type="button"
                className={categoryFilter === "all" ? "is-active" : undefined}
                onClick={() => setCategoryFilter("all")}
              >
                全部分类
              </button>
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={categoryFilter === cat ? "is-active" : undefined}
                  onClick={() => setCategoryFilter(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
          )}

          {authors.length > 1 && (
            <label className="study-author-select">
              <span>作者 / 出处</span>
              <select
                value={authorFilter}
                onChange={(e) => setAuthorFilter(e.target.value)}
              >
                <option value="all">全部作者 ({authors.length})</option>
                {authors.map((author) => (
                  <option key={author} value={author}>
                    {author}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <div className="study-list">
          {filteredDocs.length === 0 ? (
            <div className="study-empty-list">
              {docs.length === 0
                ? "docs/study/ 目录下暂无 Markdown 文档"
                : "没有匹配的学习资料，试试调整筛选条件"}
            </div>
          ) : (
            filteredDocs.map((doc) => {
              const isActive = activeDoc?.slug === doc.slug;
              return (
                <button
                  key={doc.slug}
                  type="button"
                  className={`study-card${isActive ? " is-active" : ""}`}
                  onClick={() => selectDoc(doc.slug)}
                >
                  <div className="study-card-top">
                    <span className={`study-badge kind-${doc.kind}`}>
                      {doc.kind === "snippet" ? "片段" : "文章"}
                    </span>
                    <span className="study-badge cat">{doc.category}</span>
                    {doc.date && <span className="study-card-date">{doc.date}</span>}
                  </div>
                  <div className="study-card-title">{doc.title}</div>
                  {doc.excerpt && <div className="study-card-excerpt">{doc.excerpt}</div>}
                  <div className="study-card-meta">
                    <span>{doc.author}</span>
                    {doc.visibility === "public" && (
                      <span className="study-pub-dot" title="标记为可对外共享">
                        可共享
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="study-reader">
        {!activeDoc ? (
          <div className="study-empty-reader">
            <h2>还没有学习资料</h2>
            <p>
              在仓库的 <code>docs/study/</code> 目录中放入 <code>.md</code> 文件和图片，点击左侧「刷新」即可在这里阅读。
            </p>
          </div>
        ) : (
          <article className="study-article">
            <header className="study-header">
              <div className="study-header-badges">
                <span className={`study-badge kind-${activeDoc.kind}`}>
                  {activeDoc.kind === "snippet" ? "精华片段" : "文章总结"}
                </span>
                <span className="study-badge cat">{activeDoc.category}</span>
                {activeDoc.notebook && (
                  <span className="study-badge notebook">笔记本：{activeDoc.notebook}</span>
                )}
                <span className={`study-badge vis-${activeDoc.visibility}`}>
                  {activeDoc.visibility === "public" ? "可公开共享" : "私有笔记"}
                </span>
              </div>

              <h1>{activeDoc.title}</h1>

              <div className="study-meta-row">
                <span>
                  <strong>作者 / 出处：</strong>
                  {activeDoc.author}
                </span>
                {activeDoc.date && (
                  <span>
                    <strong>日期：</strong>
                    {activeDoc.date}
                  </span>
                )}
                <span className="study-file-path" title="本地 Markdown 文件路径">
                  docs/study/{activeDoc.relativePath}
                </span>
              </div>

              {activeDoc.tags.length > 0 && (
                <div className="study-tags">
                  {activeDoc.tags.map((tag) => (
                    <span key={tag} className="study-tag">
                      #{tag}
                    </span>
                  ))}
                </div>
              )}
            </header>

            {(activeDoc.thesis.length > 0 || activeDoc.evidence.length > 0) && (
              <div className="study-summary-grid">
                {activeDoc.thesis.length > 0 && (
                  <div className="study-summary-box is-thesis">
                    <div className="study-summary-label">核心观点</div>
                    <ul>
                      {activeDoc.thesis.map((point, idx) => (
                        <li key={idx}>{point}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {activeDoc.evidence.length > 0 && (
                  <div className="study-summary-box is-evidence">
                    <div className="study-summary-label">证据与出处</div>
                    <ul>
                      {activeDoc.evidence.map((ev, idx) => (
                        <li key={idx}>{ev}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {activeDoc.headings.length >= 2 && (
              <nav className="study-toc" aria-label="文章目录">
                <span className="study-toc-title">目录</span>
                <div className="study-toc-links">
                  {activeDoc.headings.map((heading) => (
                    <a
                      key={heading.id}
                      href={`#${heading.id}`}
                      className={`toc-level-${Math.min(heading.level, 3)}`}
                    >
                      {heading.text}
                    </a>
                  ))}
                </div>
              </nav>
            )}

            <div className="study-prose">
              {renderBlocks(activeDoc.blocks, setLightbox)}
            </div>

            <footer className="study-footer">
              <span>只读展示模式 · 源文件位于 <code>docs/study/{activeDoc.relativePath}</code></span>
              <span>后期支持在订单复盘中通过斜杠指令直接检索并引用本文</span>
            </footer>
          </article>
        )}
      </section>

      {lightbox && (
        <div
          className="study-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={() => setLightbox(null)}
        >
          <div className="study-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="study-lightbox-close"
              onClick={() => setLightbox(null)}
              aria-label="关闭预览"
            >
              ×
            </button>
            <img src={lightbox.src} alt={lightbox.alt} />
            {(lightbox.title || lightbox.alt) && (
              <div className="study-lightbox-caption">{lightbox.title || lightbox.alt}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
