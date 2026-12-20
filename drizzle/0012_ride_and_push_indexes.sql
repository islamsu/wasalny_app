CREATE INDEX `push_token_user_idx` ON `pushTokens` (`userId`);--> statement-breakpoint
CREATE INDEX `ride_status_vehicle_idx` ON `rides` (`status`,`vehicleType`,`pickupLat`);--> statement-breakpoint
CREATE INDEX `ride_family_requested_idx` ON `rides` (`familyUserId`,`requestedAt`);--> statement-breakpoint
CREATE INDEX `ride_driver_status_idx` ON `rides` (`driverUserId`,`status`);