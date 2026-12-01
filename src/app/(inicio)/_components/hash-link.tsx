"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

// A link to a section of the home page ("/#planes"). Next does not scroll when
// the URL is already "/#planes", so after scrolling away from the section a
// second click did nothing. On the home page this scrolls to the section by
// hand, smoothly (or at once for people who asked for less motion). From other
// pages it is a normal link and the browser scrolls to the section on arrival.
export function HashLink({
  href,
  className,
  children,
}: {
  href: `/#${string}`;
  className?: string;
  children: React.ReactNode;
}) {
  const pathname = usePathname();

  function onClick(event: React.MouseEvent<HTMLAnchorElement>) {
    if (pathname !== "/") return;
    // Let the browser handle ctrl/cmd/shift clicks (open in a new tab, etc.).
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    const id = href.slice(2);
    const target = document.getElementById(id);
    if (!target) return;

    event.preventDefault();
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    window.history.replaceState(null, "", href);
  }

  return (
    <Link href={href} onClick={onClick} className={className}>
      {children}
    </Link>
  );
}
