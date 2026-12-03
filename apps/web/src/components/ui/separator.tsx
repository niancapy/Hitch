export function Separator({ vertical = false }: { vertical?: boolean }) {
  return (
    <div
      role="separator"
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      className={vertical ? 'separator vertical' : 'separator'}
    />
  )
}
