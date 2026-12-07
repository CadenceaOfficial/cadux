interface IconProps {
  name: string;
  className?: string;
  decorative?: boolean;
}

export function Icon({ name, className = "", decorative = true }: IconProps) {
  return (
    <svg className={`icon ${className}`.trim()} aria-hidden={decorative ? "true" : undefined} focusable="false">
      {!decorative && <title>{name}</title>}
      <use href={`${import.meta.env.BASE_URL}assets/icons.svg#i-${name}`} />
    </svg>
  );
}
