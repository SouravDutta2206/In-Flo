export function BrandMark({ decorative = false }: { decorative?: boolean }) {
  return (
    <span
      aria-hidden={decorative || undefined}
      className="inflo-brand-mark block size-[21px] shrink-0 rounded-[6px]"
    >
      {!decorative && <span className="sr-only">IF</span>}
    </span>
  )
}
