import { notFound } from "next/navigation";
import publicBooking from "../../../../src/v2/public-booking.js";
import v2db from "../../../../src/v2/db.js";
import ReviewsListClient from "./reviews-list-client.jsx";
import "../booking-v2.css";

export const dynamic = "force-dynamic";

async function loadShop(slug) {
  try {
    return await publicBooking.shopInfo(v2db.getBookingPool(), slug);
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

export async function generateMetadata({ params }) {
  const { slug } = await params;
  const shop = await loadShop(slug);
  return {
    title: shop ? `รีวิวจากลูกค้า · ${shop.name}` : "ไม่พบร้าน",
    robots: { index: false, follow: false }
  };
}

export default async function ReviewsPage({ params }) {
  const { slug } = await params;
  const shop = await loadShop(slug);
  if (!shop) notFound();
  return <ReviewsListClient shop={{ slug: shop.slug, name: shop.name }} />;
}
