import { useEffect, useState } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { addressHash, avatarPath, initials } from "@/lib/avatar";
import { cn } from "@/lib/utils";

/**
 * A person's Gravatar picture, or their initials while it loads and when they
 * haven't set one (the edge answers 404, so the image never shows).
 */
export function PersonAvatar({
  address,
  name,
  className,
  fallbackClassName = "bg-muted text-muted-foreground",
  letters,
}: {
  address: string | null | undefined;
  name?: string | null;
  className?: string;
  fallbackClassName?: string;
  /** How many letters to show without a picture: 1 for senders, 2 for you. */
  letters?: 1 | 2;
}) {
  const [hash, setHash] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setHash(null);
    if (address?.includes("@")) void addressHash(address).then((h) => live && setHash(h));
    return () => {
      live = false;
    };
  }, [address]);
  const text = address || name ? initials(name, address ?? "") : "";
  return (
    <Avatar className={className}>
      {hash && <AvatarImage src={avatarPath(hash)} alt="" referrerPolicy="no-referrer" className="object-cover" />}
      <AvatarFallback className={cn("text-xs", fallbackClassName)}>{letters === 2 ? text : text.slice(0, 1)}</AvatarFallback>
    </Avatar>
  );
}
