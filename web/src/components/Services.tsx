// Services panel: the declared cards that are *checked* (a link, a probe, or JSON metrics).
// Everything lives in CardsPanel — the two plugins differ only in which routes they call.
import CardsPanel from './CardsPanel'

export default function Services() {
  return <CardsPanel kind="services" />
}
