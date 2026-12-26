CREATE TABLE `orders` (`id` int unsigned NOT NULL AUTO_INCREMENT, `placed_at` datetime NOT NULL, `status` enum('new','paid') NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB;
