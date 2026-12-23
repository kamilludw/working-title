import type { ComponentProps } from 'react'

export const SidebarFrame = ({ children, ...nav }: Omit<ComponentProps<'nav'>, 'className'>) => (
  <nav
    // As wide as its longest name needs.
    className="flex w-max min-w-45 max-w-[40vw] shrink-0 flex-col border-r border-line bg-panel"
    {...nav}
  >
    <div className="drag h-11 shrink-0" />
    {children}
  </nav>
)
